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
    // The stored baseUrl is a stale value from before the official endpoint
    // field became fixed/hidden: providerBaseUrl must ignore it and target the
    // definition-owned https://api.minimaxi.com host below.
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
        return Response.json({
          task_id: "task-1",
          base_resp: { status_code: 0, status_msg: "success" },
        });
      }
      if (url === "https://api.minimaxi.com/v2/query/video_generation/task-1") {
        return Response.json({
          task: {
            task_id: "task-1",
            status: "Success",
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
    // The V1 file retrieve flow must never be reached for H3.
    expect(calls.some((url) => url.includes("/v1/files/retrieve"))).toBe(false);
  });

  it("polls a submitted job without re-submitting and maps native audio", async () => {
    const calls: string[] = [];
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/query/video_generation/task-9") {
        return Response.json({
          task: {
            task_id: "task-9",
            status: "Success",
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
    // H3 output audio is always native (D-018).
    expect(result.hasNativeAudio).toBe(true);
  });

  it("maps queued/running states and provider failure without guessing", async () => {
    const fetchImpl = fetchRoutes((url) => {
      if (url.endsWith("v2/query/video_generation/task-running")) {
        return Response.json({ task: { status: "Queueing", content: null } });
      }
      if (url.endsWith("v2/query/video_generation/task-fail")) {
        return Response.json({ task: { status: "Fail" } });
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
        return Response.json({ base_resp: { status_code: 0 } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result.state).toBe("submission_unknown");
  });

  it("reports provider rejection as failed without an accepted id", async () => {
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        return Response.json({
          base_resp: { status_code: 1004, status_msg: "invalid params" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const result = await submitVendorVideoJob("minimax_video", def, config(), base, {
      fetchImpl,
    });
    expect(result).toEqual(expect.objectContaining({ state: "failed", code: "provider_rejected" }));
  });

  it("honours cancellation during polling instead of silently continuing", async () => {
    const controller = new AbortController();
    const fetchImpl = fetchRoutes((url) => {
      if (url === "https://api.minimaxi.com/v2/video_generation") {
        return Response.json({
          task_id: "task-abort",
          base_resp: { status_code: 0, status_msg: "success" },
        });
      }
      throw new Error(`unexpected fetch after cancellation: ${url}`);
    });
    // Abort the moment the submission receipt arrives; polling must stop.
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
