/**
 * MiniMax V2 的查询与失败恢复守护（T013，D-018）。
 *
 * 守护的契约：v2 创建成功响应只带 task_id（没有 v1 的 base_resp，业务错误一律 HTTP 4xx）；
 * 提交后走 path-based `/v2/query/video_generation/{taskId}`，成功从
 * `task.content.url` 取结果，H3 不再走 V1 的 `/v1/files/retrieve`；轮询不重新提交；
 * 终态大小写归一（v2 实测小写 succeeded/failed/cancelled，失败原因在 task.error.message）；
 * Queueing 映射 running；网络故障与 2xx 无回执都归
 * `submission_unknown` 并保留 `requestKey`（重试据此复用，不会重复计费）；provider 显式
 * 拒绝是 `failed`；`AbortSignal` 触发时立即停止轮询。
 * `pollIntervalMs: 1`、空 `sleep` 与固定 URL 都是为了让测试快且可复现，不真等待。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-018）
 */
import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  type VideoJobParams,
  pollVendorVideoJob,
  runVendorVideoJob,
  submitVendorVideoJob,
} from "../vendorVideo.js";

const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "hailuo-minimax");
if (!def) throw new Error("missing hailuo-minimax provider fixture");

function config(): ProviderConfig {
  return {
    id: "cfg-1",
    providerId: def!.id,
    enabled: true,
    // 存的 baseUrl 是官方端点字段变 fixed/隐藏之前留下的旧值：providerBaseUrl 必须
    // 忽略它，改用 definition 拥有的 https://api.minimaxi.com 主机。
    inputValues: { apiKey: "key", baseUrl: "https://video.test" },
    enabledModels: ["MiniMax-H3"],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  };
}

const base: VideoJobParams = {
  modelName: "MiniMax-H3",
  prompt: "A paper boat crossing a puddle",
  durationSec: 6,
  resolution: "768P",
  aspect: "16:9",
  requestKey: "req-h3-1",
  generateAudio: true,
};

function fetchRoutes(
  routes: (url: string, calls: string[]) => Response,
  calls: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return routes(url, calls);
  }) as typeof fetch;
}

describe("MiniMax V2 query and recovery (T013, D-018)", () => {
  it("reads the final URL from task.content.url via the path-based V2 query", async () => {
    const calls: string[] = [];
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        // 官方 v2 契约：成功响应只带 task_id，没有 v1 那样的 base_resp。
        return Response.json({ task_id: "task-1" });
      }
      if (url === "https://api.minimaxi.com/v2/query/video_generation/task-1") {
        return Response.json({
          task: {
            task_id: "task-1",
            status: "succeeded",
            content: { url: "https://cdn.test/h3.mp4" },
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }, calls);
    await expect(
      runVendorVideoJob("minimax_video", def, config(), base, {
        fetchImpl,
        pollIntervalMs: 1,
        pollTimeoutMs: 200,
        sleep: async () => {},
      }),
    ).resolves.toBe("https://cdn.test/h3.mp4");
    expect(calls).toEqual([
      "https://api.minimaxi.com/v2/video_generation",
      "https://api.minimaxi.com/v2/query/video_generation/task-1",
    ]);
    // H3 绝不能走到 V1 的 file retrieve 流程。
    expect(calls.some((url) => url.includes("/v1/files/retrieve"))).toBe(false);
  });

  it("polls a submitted job without re-submitting and maps native audio", async () => {
    const calls: string[] = [];
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/query/video_generation/task-9") {
        return Response.json({
          task: {
            task_id: "task-9",
            status: "succeeded",
            content: { url: "https://cdn.test/9.mp4" },
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }, calls);
    const result = await pollVendorVideoJob("minimax_video", def, config(), "task-9", {
      fetchImpl,
      modelName: "MiniMax-H3",
    });
    expect(result.state).toBe("succeeded");
    expect(result.resultUrl).toBe("https://cdn.test/9.mp4");
    // H3 输出音频恒为原生（D-018）。
    expect(result.hasNativeAudio).toBe(true);
  });

  it("maps queued/running, vendor failure (lowercase status + task.error) and cancelled", async () => {
    // 2026-10-04 实测：v2 终态是小写，失败原因在 task.error.message——曾经只认 v1 风格的
    // "Fail"，厂商早已异步失败、本地却一直当 running 轮到超时，卡片永远空转。
    const fetchImpl = fetchRoutes((url) => {
      if (url.endsWith("v2/query/video_generation/task-running")) {
        return Response.json({ task: { status: "Queueing", content: null } });
      }
      if (url.endsWith("v2/query/video_generation/task-fail")) {
        return Response.json({
          task: {
            status: "failed",
            error: {
              code: "2013",
              message:
                "content[1].image_url: invalid param: image url must be http(s):// or data:...;base64",
            },
          },
        });
      }
      if (url.endsWith("v2/query/video_generation/task-cancel")) {
        return Response.json({ task: { status: "cancelled" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const running = await pollVendorVideoJob("minimax_video", def, config(), "task-running", {
      fetchImpl,
      modelName: "MiniMax-H3",
    });
    expect(running.state).toBe("running");
    const failed = await pollVendorVideoJob("minimax_video", def, config(), "task-fail", {
      fetchImpl,
      modelName: "MiniMax-H3",
    });
    expect(failed.state).toBe("failed");
    expect(failed.error).toBe(
      "content[1].image_url: invalid param: image url must be http(s):// or data:...;base64",
    );
    const cancelled = await pollVendorVideoJob("minimax_video", def, config(), "task-cancel", {
      fetchImpl,
      modelName: "MiniMax-H3",
    });
    expect(cancelled.state).toBe("cancelled");
  });

  it("keeps a transport timeout as submission_unknown and never re-bills on retry", async () => {
    const fetchImpl = fetchRoutes(() => {
      throw new TypeError("fetch failed");
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result).toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "req-h3-1" }),
    );
  });

  it("surfaces a 2xx response without a receipt as submission_unknown", async () => {
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        // 2xx 却拿不到 task_id：既不能当 accepted，也不能当被拒，只能留「结果未知」边界。
        return Response.json({});
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result.state).toBe("submission_unknown");
  });

  it("accepts the real v2 create shape (task_id only, no base_resp) as an accepted submission", async () => {
    // 回归守护（2026-10-04）：v2 成功响应没有 base_resp，曾经被 Number(undefined)=NaN
    // 误判成非 0 而报 "Hailuo rejected submission"——真实调用全挂、测试却全绿，
    // 因为 fixture 自己也编造了 base_resp。
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        return Response.json({ task_id: "task-real-shape" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result).toEqual({ state: "accepted", jobId: "task-real-shape" });
  });

  it("reports a v1-style 2xx + non-zero base_resp as provider rejection", async () => {
    // v1（Hailuo 2.3/02）把业务错误包在 2xx + base_resp 里，这是那条路径的契约。
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v1/video_generation") {
        return Response.json({
          base_resp: { status_code: 1004, status_msg: "invalid params" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob(
      "minimax_video",
      def,
      config(),
      { ...base, modelName: "MiniMax-Hailuo-2.3" },
      { fetchImpl },
    );
    expect(result).toEqual(
      expect.objectContaining({
        state: "failed",
        code: "provider_rejected",
        message: "invalid params",
      }),
    );
  });

  it("reports a v2 HTTP 4xx rejection as failed with the response body", async () => {
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        return Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "prompt required" } },
          { status: 400 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result).toEqual(expect.objectContaining({ state: "failed", code: "provider_rejected" }));
    expect(result.state === "failed" && result.message).toContain("prompt required");
  });

  it("honours cancellation during polling instead of silently continuing", async () => {
    const controller = new AbortController();
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        return Response.json({ task_id: "task-abort" });
      }
      throw new Error(`unexpected fetch after cancellation: ${url}`);
    });
    // 受理回执一到就 abort：轮询必须停下来。
    await expect(
      runVendorVideoJob("minimax_video", def, config(), base, {
        fetchImpl,
        signal: controller.signal,
        pollIntervalMs: 1,
        pollTimeoutMs: 200,
        sleep: async () => {
          controller.abort();
        },
      }),
    ).rejects.toThrow(/cancel/i);
  });
});
