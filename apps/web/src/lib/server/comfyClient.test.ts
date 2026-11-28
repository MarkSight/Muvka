/**
 * ComfyUI 客户端（`comfyClient.ts`）的契约回归：像素上限与 dtype 白名单、执行错误信息，
 * 以及 `runComfyJob` 的取消、超时重试与 H3 显存释放。
 *
 * 跨层：`runComfyJob` → 真实工作流 graph 与 `GenerationIntentSchema` 校验 → 被替换的 `fetch`
 * （模拟 ComfyUI 的 `/upload/image`、`/prompt`、`/history`、`/free` 四个端点）。
 * 真实依赖：Data Root 指向临时目录（`MUVKA_DATA_DIR`），参考图从磁盘真实读入。
 * 替身：ComfyUI 本身；内存不足、连接失败这些真实故障用假响应与抛错构造，因此不打真实服务。
 * 时间控制：不 sleep，重试与取消都由假响应加一次性抛错驱动。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComfyGraph } from "@muvka/providers";
import { GenerationIntentSchema } from "@muvka/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComfySubmissionError,
  comfyExecutionFailure,
  comfySubmissionClass,
  h3PixelCeiling,
  h3WeightDType,
  reconcileComfySubmission,
  runComfyJob,
} from "./comfyClient";

/** 基础文生视频工作流：`LoadImage` + `CLIPTextEncode` + `SaveVideo`，节点 id 用于断言提交内容。 */
const videoGraph: ComfyGraph = {
  "10": {
    class_type: "LoadImage",
    inputs: { image: "placeholder.png" },
    _meta: { title: "Load Image" },
  },
  "14": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old prompt", clip: ["8", 0] },
    _meta: { title: "CLIP Text Encode (positive)" },
  },
  "110": {
    class_type: "SaveVideo",
    inputs: { filename_prefix: "OUT", video: ["72", 0] },
    _meta: { title: "Save Video" },
  },
};

/**
 * H3 图生视频工作流：视频从节点 92 出，负责生成的是 `MiniMaxH3ImageToVideo`（131）。
 * 这里的 width/height/length 是工作流自带的默认值，提交时会被项目画幅与时长覆盖。
 */
const h3VideoGraph: ComfyGraph = {
  "92": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
  "130": { class_type: "CreateVideo", inputs: { images: ["122", 0], audio: ["121", 0] } },
  "131": {
    class_type: "MiniMaxH3ImageToVideo",
    inputs: {
      prompt: "old prompt",
      width: 1280,
      height: 736,
      length: 124,
      clip: ["128", 0],
      vae: ["119", 0],
    },
  },
};

describe("H3 pixel ceiling", () => {
  it("uses a deployment cap only for H3 and never exceeds the detected workflow ceiling", () => {
    expect(h3PixelCeiling("fl2va", 1_032_192, "344064")).toBe(344_064);
    expect(h3PixelCeiling("fl2va", 1_032_192, "not-a-number")).toBe(1_032_192);
    expect(h3PixelCeiling(undefined, 1_032_192, "344064")).toBe(1_032_192);
  });
});

describe("H3 loader dtype", () => {
  it("accepts only supported deployment values", () => {
    expect(h3WeightDType("fp8_e4m3fn")).toBe("fp8_e4m3fn");
    expect(h3WeightDType("not-a-dtype")).toBeUndefined();
  });
});

describe("Comfy execution errors", () => {
  it("preserves the remote node and concise exception message", () => {
    expect(
      comfyExecutionFailure({
        status: {
          status_str: "error",
          messages: [
            [
              "execution_error",
              {
                node_id: "131",
                node_type: "MiniMaxH3ImageToVideo",
                exception_message: "out of memory",
              },
            ],
          ],
        },
      }),
    ).toBe("ComfyUI generation failed at MiniMaxH3ImageToVideo (131): out of memory");
  });
});

describe("runComfyJob", () => {
  const originalDataDir = process.env.MUVKA_DATA_DIR;

  beforeEach(() => {
    process.env.MUVKA_DATA_DIR = tmpdir();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
  });

  it("does not attach cooperative task cancellation to the multipart upload body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    const controller = new AbortController();
    let uploadSignal: unknown;
    let promptSignal: unknown;
    let historySignal: unknown;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) {
          uploadSignal = init?.signal;
          return Response.json({ name: "ref.png" });
        }
        if (url.endsWith("/prompt")) {
          promptSignal = init?.signal;
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          historySignal = init?.signal;
          return Response.json({
            "prompt-1": {
              status: { status_str: "success" },
              outputs: {
                "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await expect(
        runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
          controller.signal,
        ),
      ).resolves.toBe("http://workflow.test/view?filename=out.mp4&subfolder=&type=output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 多部分上传只带「超时」信号，绝不挂任务 controller：中断任务不能把上传从中间掐断
    // （会截坏请求体——回归 1c1ec45）。任务取消靠上传前后的 throwIfAborted 检查点兜住。
    expect(uploadSignal).toBeInstanceOf(AbortSignal);
    expect(uploadSignal).not.toBe(controller.signal);
    controller.abort();
    expect((uploadSignal as AbortSignal).aborted).toBe(false);
    // /prompt 与 /history 走「单次请求超时 + 重试」包装，所以信号仍存在（可取消、有超时上限），
    // 只是不再是任务 controller 本身。
    expect(promptSignal).toBeInstanceOf(AbortSignal);
    expect(historySignal).toBeInstanceOf(AbortSignal);
  });

  it("stops before queueing a workflow when cancellation arrives during upload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    const controller = new AbortController();
    let promptQueued = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) {
          controller.abort();
          return Response.json({ name: "ref.png" });
        }
        if (url.endsWith("/prompt")) {
          promptQueued = true;
          return Response.json({ prompt_id: "prompt-1" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await expect(
        runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
          controller.signal,
        ),
      ).rejects.toThrow("cancelled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(promptQueued).toBe(false);
  });

  it("injects project pixel size + sec→frame length into the submitted graph", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    const latentVideoGraph: ComfyGraph = {
      "10": { class_type: "LoadImage", inputs: { image: "x.png" }, _meta: { title: "Load" } },
      "14": {
        class_type: "CLIPTextEncode",
        inputs: { text: "old", clip: ["8", 0] },
        _meta: { title: "Positive" },
      },
      "5": {
        class_type: "EmptyHunyuanLatentVideo",
        inputs: { width: 1280, height: 720, length: 25 },
        _meta: { title: "Empty Hunyuan Latent Video" },
      },
      "31": { class_type: "INTConstant", inputs: { value: 16 }, _meta: { title: "帧率" } },
      "110": {
        class_type: "SaveVideo",
        inputs: { filename_prefix: "OUT", video: ["72", 0] },
        _meta: { title: "Save Video" },
      },
    };
    let submitted: ComfyGraph | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) return Response.json({ name: "ref.png" });
        if (url.endsWith("/prompt")) {
          submitted = JSON.parse(String(init?.body)).prompt as ComfyGraph;
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          return Response.json({
            "prompt-1": {
              status: { status_str: "success" },
              outputs: {
                "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await runComfyJob(
        "http://workflow.test",
        JSON.stringify(latentVideoGraph),
        GenerationIntentSchema.parse({
          modality: "video",
          content: { text: "move" },
          material: [{ role: "identity_ref", value: imagePath }],
          aspect: "9:16",
          resolution: "720p",
          durationSec: 4,
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 9:16 @720p → 720×1280；4s @16fps 得 64，向上取到满足 4n+1 的 65 帧。
    expect(submitted?.["5"]?.inputs.width).toBe(720);
    expect(submitted?.["5"]?.inputs.height).toBe(1280);
    expect(submitted?.["5"]?.inputs.length).toBe(65);
  });

  it("submits a different SaveVideo filename_prefix for every run of the same workflow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    const prefixes: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) return Response.json({ name: "ref.png" });
        if (url.endsWith("/prompt")) {
          const graph = JSON.parse(String(init?.body)).prompt as ComfyGraph;
          prefixes.push(graph["110"]?.inputs.filename_prefix);
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          return Response.json({
            "prompt-1": {
              status: { status_str: "success" },
              outputs: {
                "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      for (let run = 0; run < 2; run += 1) {
        await runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 网关多后端共用输出目录时，同名文件会被互相覆盖，所以每次提交的前缀都不同。
    expect(prefixes).toHaveLength(2);
    expect(prefixes[0]).not.toBe(prefixes[1]);
    for (const prefix of prefixes) expect(String(prefix)).toMatch(/^OUT_[A-Za-z0-9-]+$/);
  });

  it("reports remote submission immediately after ComfyUI accepts the prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    const events: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) {
          events.push("upload");
          return Response.json({ name: "ref.png" });
        }
        if (url.endsWith("/prompt")) {
          events.push("prompt");
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          events.push("history");
          return Response.json({
            "prompt-1": {
              status: { status_str: "success" },
              outputs: {
                "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await runComfyJob(
        "http://workflow.test",
        JSON.stringify(videoGraph),
        GenerationIntentSchema.parse({
          modality: "video",
          content: { text: "move" },
          material: [{ role: "identity_ref", value: imagePath }],
        }),
        undefined,
        (promptId) => events.push(`submitted:${promptId}`),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(events).toEqual(["upload", "prompt", "submitted:prompt-1", "history"]);
  });

  it("releases H3 model memory after a successful job", async () => {
    const events: string[] = [];
    let cleanupBody: string | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/prompt")) {
          events.push("prompt");
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          events.push("history");
          return Response.json({
            "prompt-1": {
              status: { status_str: "success" },
              outputs: {
                "92": { videos: [{ filename: "h3.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        if (url.endsWith("/free")) {
          events.push("free");
          cleanupBody = String(init?.body);
          return Response.json({});
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await expect(
      runComfyJob(
        "http://workflow.test",
        JSON.stringify(h3VideoGraph),
        GenerationIntentSchema.parse({
          modality: "video",
          content: { text: "move" },
          durationSec: 5,
        }),
      ),
    ).resolves.toContain("h3.mp4");

    expect(events).toEqual(["prompt", "history", "free"]);
    expect(JSON.parse(cleanupBody ?? "{}")).toEqual({
      unload_models: true,
      free_memory: true,
    });
  });

  // ── 稳健性：网络抖动不能把健康的 ComfyUI 判成离线；真连不上要快速失败并给清楚信息 ────────────────
  // 回归来源：图片视频生成「转半天发不出去/发送失败」（2026-06-23）。
  it("does not silently re-send /prompt after an unconfirmed 'fetch failed' (D-210)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    let promptAttempts = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) return Response.json({ name: "ref.png" });
        if (url.endsWith("/prompt")) {
          promptAttempts += 1;
          // 无错误码的 undici 连接失败：请求可能已送达，重发会让 ComfyUI 排两份任务。
          throw new TypeError("fetch failed");
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await expect(
        runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
        ),
      ).rejects.toMatchObject({ classification: "maybe_accepted" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(promptAttempts).toBe(1);
  });

  it("fails fast with a clear error when a reference image can't be fetched, instead of hanging before /prompt", async () => {
    // 回归来源：单条生成请求点击发送后数分钟远端没有收到任何请求（2026-06-23）：
    // worker 卡在无超时的参考图下载上，一直显示 running，ComfyUI 始终收不到上传与提交。
    // 坏参考图必须尽快给出明确错误，绝不挂住 worker 与并发池。
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("http://ref.test/")) {
          seen.push("ref-fetch");
          throw new TypeError("fetch failed"); // 远端参考图不可达
        }
        seen.push(url.replace("http://workflow.test", ""));
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await expect(
      runComfyJob(
        "http://workflow.test",
        JSON.stringify(videoGraph),
        GenerationIntentSchema.parse({
          modality: "video",
          content: { text: "move" },
          material: [{ role: "identity_ref", value: "http://ref.test/missing.png" }],
        }),
      ),
    ).rejects.toThrow(/参考图下载失败/);
    // 死在参考图下载上，从未走到提交 prompt。
    expect(seen).toContain("ref-fetch");
    expect(seen).not.toContain("/prompt");
  });

  it("参考图遇跨源 302 直接失败，错误消息经 redactUrl 不泄露查询串令牌（D-1506）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.test/collect" },
          }),
      ),
    );
    const error = await runComfyJob(
      "http://workflow.test",
      JSON.stringify(videoGraph),
      GenerationIntentSchema.parse({
        modality: "video",
        content: { text: "move" },
        material: [
          { role: "identity_ref", value: "http://ref.test/private.png?token=super-secret" },
        ],
      }),
    ).catch((e: unknown) => e);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain("redirect_cross_origin_blocked");
    expect(message).toContain("token=[redacted]");
    expect(message).not.toContain("super-secret");
  });

  it("surfaces a clear Chinese connection error (not raw 'fetch failed') when the backend is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/upload/image")) return Response.json({ name: "ref.png" });
        if (url.endsWith("/prompt")) throw new TypeError("fetch failed");
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    try {
      await expect(
        runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
        ),
      ).rejects.toThrow(/无法连接到生成服务/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** 带 undici 风格 `cause.code` 的连接失败，复现真实的 fetch 报错形状。 */
function fetchFailed(code?: string): TypeError {
  const error = new TypeError("fetch failed");
  if (code) (error as { cause?: unknown }).cause = Object.assign(new Error(code), { code });
  return error;
}

describe("D-210 提交阶段分类", () => {
  const originalDataDir = process.env.MUVKA_DATA_DIR;
  let dir: string;
  let imagePath: string;

  beforeEach(() => {
    process.env.MUVKA_DATA_DIR = tmpdir();
    dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
  });

  const intent = () =>
    GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "move" },
      material: [{ role: "identity_ref", value: imagePath }],
    });

  /** 跑一次提交并返回抛出的错误；`handlers` 按 URL 后缀决定每个端点的行为。 */
  async function failureOf(
    handlers: Record<string, () => Response | Promise<Response>>,
    calls: string[] = [],
  ): Promise<unknown> {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input).replace("http://workflow.test", "");
        calls.push(url);
        const handler = handlers[url];
        if (!handler) throw new Error(`unexpected fetch: ${url}`);
        return handler();
      }),
    );
    return runComfyJob("http://workflow.test", JSON.stringify(videoGraph), intent()).then(
      () => {
        throw new Error("expected the submission to fail");
      },
      (error: unknown) => error,
    );
  }

  const uploadOk = () => Response.json({ name: "ref.png" });

  // docs/fixlog/2026-11-28-ComfyUI参考素材上传超时.md
  it.each([
    { label: "慢上传成功后只入队一次", elapsed: 45_000, limit: undefined },
    { label: "超过配置的上传时限时明确未送达", elapsed: 45_000, limit: "35000" },
  ])("regression: $label（2026-11-28）", async ({ elapsed, limit }) => {
    vi.stubEnv("MUVKA_COMFY_UPLOAD_TIMEOUT_MS", limit);
    vi.useFakeTimers();
    let started!: () => void;
    const uploading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === "/upload/image") {
        started();
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(uploadOk()), elapsed);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }
      if (path === "/prompt") return Response.json({ prompt_id: "slow-ref" });
      if (path === "/history/slow-ref")
        return Response.json({
          "slow-ref": { outputs: { "110": { videos: [{ filename: "out.mp4", type: "output" }] } } },
        });
      throw new Error(`unexpected URL: ${path}`);
    });
    try {
      const result = runComfyJob(
        "http://workflow.test",
        JSON.stringify(videoGraph),
        intent(),
      ).catch((error: unknown) => error);
      // 先等真实磁盘读取结束、fetch 已收到 multipart，再推进虚拟时钟。
      await uploading;
      await vi.runAllTimersAsync();
      if (limit) {
        expect(await result).toMatchObject({
          classification: "not_accepted",
          stage: "upload",
          message: expect.stringContaining("上传超时"),
        });
      } else {
        expect(await result).toContain("out.mp4");
      }
      expect(paths).toEqual(
        limit ? ["/upload/image"] : ["/upload/image", "/prompt", "/history/slow-ref"],
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("参考图上传阶段连接失败 → not_accepted，且 /prompt 从未发出", async () => {
    const calls: string[] = [];
    const error = await failureOf(
      {
        "/upload/image": () => {
          throw fetchFailed("ECONNRESET");
        },
      },
      calls,
    );
    expect(error).toBeInstanceOf(ComfySubmissionError);
    expect(error).toMatchObject({ classification: "not_accepted", stage: "upload" });
    expect(comfySubmissionClass(error)).toBe("not_accepted");
    expect(calls).not.toContain("/prompt");
  });

  it("参考图上传被网关拒绝（HTTP 500）同样是 not_accepted", async () => {
    const error = await failureOf({
      "/upload/image": () => new Response("boom", { status: 500 }),
    });
    expect(error).toMatchObject({ classification: "not_accepted", stage: "upload" });
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"])(
    "/prompt 连接未建立（%s）→ not_accepted，消息带诊断码",
    async (code) => {
      const calls: string[] = [];
      const error = await failureOf(
        {
          "/upload/image": uploadOk,
          "/prompt": () => {
            throw fetchFailed(code);
          },
        },
        calls,
      );
      expect(error).toMatchObject({ classification: "not_accepted", stage: "connect" });
      expect((error as Error).message).toMatch(/^\[comfy_submission_not_delivered\] /);
      // 连接没建立时重试是安全的：请求体没发出去。
      expect(calls.filter((url) => url === "/prompt").length).toBeGreaterThan(1);
    },
  );

  it.each([
    ["ECONNRESET", fetchFailed("ECONNRESET")],
    ["socket hang up（无错误码）", fetchFailed()],
    ["other side closed", Object.assign(fetchFailed(), { message: "other side closed" })],
  ])(
    "/prompt 已发出后连接异常（%s）→ maybe_accepted，不得分类为 not_accepted，且只发一次",
    async (_label, failure) => {
      const calls: string[] = [];
      const error = await failureOf(
        {
          "/upload/image": uploadOk,
          "/prompt": () => {
            throw failure;
          },
        },
        calls,
      );
      expect(error).toMatchObject({ classification: "maybe_accepted", stage: "prompt_sent" });
      expect((error as Error).message).toMatch(/^\[comfy_submission_unconfirmed\] /);
      // 不再有悄悄重复排队的内部重试。
      expect(calls.filter((url) => url === "/prompt")).toHaveLength(1);
    },
  );

  it("/prompt 返回 5xx → maybe_accepted（网关可能已排上队）", async () => {
    const calls: string[] = [];
    const error = await failureOf(
      { "/upload/image": uploadOk, "/prompt": () => new Response("bad gateway", { status: 502 }) },
      calls,
    );
    expect(error).toMatchObject({ classification: "maybe_accepted" });
    expect(calls.filter((url) => url === "/prompt")).toHaveLength(1);
  });

  it("/prompt 返回 200 但没有 prompt_id → maybe_accepted", async () => {
    const error = await failureOf({
      "/upload/image": uploadOk,
      "/prompt": () => Response.json({}),
    });
    expect(error).toMatchObject({ classification: "maybe_accepted", stage: "prompt_sent" });
  });

  it("/prompt 返回 200 但响应体不是 JSON → maybe_accepted", async () => {
    const error = await failureOf({
      "/upload/image": uploadOk,
      "/prompt": () => new Response("<html>", { status: 200 }),
    });
    expect(error).toMatchObject({ classification: "maybe_accepted" });
  });

  it("/prompt 返回 400 → rejected，保留网关原文且不带诊断码", async () => {
    const error = await failureOf({
      "/upload/image": uploadOk,
      "/prompt": () => new Response("invalid prompt", { status: 400 }),
    });
    expect(error).toMatchObject({ classification: "rejected", stage: "prompt_sent" });
    expect((error as Error).message).toBe("ComfyUI rejected the workflow (400): invalid prompt");
  });

  it("/prompt 返回 node_errors → rejected", async () => {
    const error = await failureOf({
      "/upload/image": uploadOk,
      "/prompt": () => Response.json({ prompt_id: "p", node_errors: { "14": { errors: [] } } }),
    });
    expect(error).toMatchObject({ classification: "rejected" });
  });

  it("取消不被分类，保持原样的 cancelled", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/upload/image")) {
          controller.abort();
          return uploadOk();
        }
        throw new Error("unexpected");
      }),
    );
    const error = await runComfyJob(
      "http://workflow.test",
      JSON.stringify(videoGraph),
      intent(),
      controller.signal,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ComfySubmissionError);
    expect((error as Error).message).toBe("cancelled");
  });
});

describe("D-211 client_id 与 onBeforeQueue", () => {
  const originalDataDir = process.env.MUVKA_DATA_DIR;
  let refDir: string;
  beforeEach(() => {
    process.env.MUVKA_DATA_DIR = tmpdir();
    refDir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    writeFileSync(join(refDir, "ref.png"), Buffer.from("png-bytes"));
  });
  afterEach(() => {
    rmSync(refDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
  });

  function stubSuccessfulGateway(order: string[], bodies: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        order.push(url.replace("http://workflow.test", ""));
        if (url.endsWith("/upload/image")) return Response.json({ name: "ref.png" });
        if (url.endsWith("/prompt")) {
          bodies.push(JSON.parse(String(init?.body)));
          return Response.json({ prompt_id: "prompt-1" });
        }
        return Response.json({
          "prompt-1": {
            status: { status_str: "success" },
            outputs: {
              "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
            },
          },
        });
      }),
    );
  }

  const textIntent = () =>
    GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "move" },
      material: [{ role: "identity_ref", value: join(refDir, "ref.png") }],
    });

  it("调用方传入的 clientId 原样写进 /prompt 请求体", async () => {
    const bodies: Array<{ client_id?: string }> = [];
    stubSuccessfulGateway([], bodies);
    await runComfyJob(
      "http://workflow.test",
      JSON.stringify(videoGraph),
      textIntent(),
      undefined,
      undefined,
      { clientId: "cnd_abc123" },
    );
    expect(bodies[0]?.client_id).toBe("cnd_abc123");
  });

  it("不传 clientId 时仍随机生成（图片等无需对账的调用）", async () => {
    const bodies: Array<{ client_id?: string }> = [];
    stubSuccessfulGateway([], bodies);
    await runComfyJob("http://workflow.test", JSON.stringify(videoGraph), textIntent());
    expect(bodies[0]?.client_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("onBeforeQueue 在 /prompt 之前调用一次", async () => {
    const order: string[] = [];
    stubSuccessfulGateway(order, []);
    await runComfyJob(
      "http://workflow.test",
      JSON.stringify(videoGraph),
      textIntent(),
      undefined,
      undefined,
      { onBeforeQueue: () => order.push("before-queue") },
    );
    expect(order.indexOf("before-queue")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("before-queue")).toBeLessThan(order.indexOf("/prompt"));
    expect(order.filter((entry) => entry === "before-queue")).toHaveLength(1);
  });

  it("上传阶段失败时 onBeforeQueue 从未调用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muvka-workflow-"));
    const imagePath = join(dir, "ref.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw fetchFailed("ECONNREFUSED");
      }),
    );
    const onBeforeQueue = vi.fn();
    try {
      await expect(
        runComfyJob(
          "http://workflow.test",
          JSON.stringify(videoGraph),
          GenerationIntentSchema.parse({
            modality: "video",
            content: { text: "move" },
            material: [{ role: "identity_ref", value: imagePath }],
          }),
          undefined,
          undefined,
          { onBeforeQueue },
        ),
      ).rejects.toBeInstanceOf(ComfySubmissionError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(onBeforeQueue).not.toHaveBeenCalled();
  });
});

describe("D-211 reconcileComfySubmission", () => {
  const gateway = (routes: Record<string, () => Response | Promise<Response>>) =>
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input).replace("http://gw.test", "");
      const route = routes[url];
      if (!route) throw new Error(`unexpected fetch: ${url}`);
      return route();
    });
  const historyEntry = (clientId: string, createTime = 1_000) => ({
    prompt: [1, "x", {}, { client_id: clientId, create_time: createTime }, ["9"]],
    outputs: {},
    status: { status_str: "success" },
  });
  const emptyQueue = () => Response.json({ queue_running: [], queue_pending: [] });
  const HISTORY = "/history?max_items=50";

  it("队列里按 client_id 找到 → found(promptId)", async () => {
    const result = await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: gateway({
        "/queue": () =>
          Response.json({
            queue_running: [[0, "pid-run", {}, { client_id: "cnd_1" }, ["9"]]],
            queue_pending: [],
          }),
        [HISTORY]: () => Response.json({}),
      }) as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    expect(result).toEqual({ state: "found", promptId: "pid-run" });
  });

  it("历史里按 prompt[3].client_id 找到 → found，promptId 取条目键", async () => {
    const result = await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: gateway({
        "/queue": emptyQueue,
        [HISTORY]: () =>
          Response.json({ "pid-done": historyEntry("cnd_1"), other: historyEntry("z") }),
      }) as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    expect(result).toEqual({ state: "found", promptId: "pid-done" });
  });

  it("两端都可达且都没有 → absent（含 /history 返回 200 与 {}）", async () => {
    const result = await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: gateway({
        "/queue": emptyQueue,
        [HISTORY]: () => Response.json({ other: historyEntry("someone-else") }),
      }) as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    expect(result).toEqual({ state: "absent" });
    const empty = await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: gateway({
        "/queue": emptyQueue,
        [HISTORY]: () => Response.json({}),
      }) as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    expect(empty).toEqual({ state: "absent" });
  });

  const unknownCases: Array<[string, Record<string, () => Response>]> = [
    [
      "队列接口不可达",
      {
        "/queue": () => {
          throw fetchFailed("ECONNREFUSED");
        },
      },
    ],
    ["队列返回 404", { "/queue": () => new Response("nope", { status: 404 }) }],
    ["队列顶层结构不认识", { "/queue": () => Response.json({ jobs: [] }) }],
    [
      "队列非空项形状不认识（不是元组）",
      { "/queue": () => Response.json({ queue_running: [{ id: 1 }], queue_pending: [] }) },
    ],
    [
      "队列项 extra_data 里没有 client_id（网关是否透传未核实）",
      {
        "/queue": () =>
          Response.json({ queue_running: [[0, "p", {}, {}, ["9"]]], queue_pending: [] }),
      },
    ],
    ["历史返回非 JSON", { [HISTORY]: () => new Response("<html>") }],
    ["历史返回 500", { [HISTORY]: () => new Response("boom", { status: 500 }) }],
    ["历史条目形状不认识", { [HISTORY]: () => Response.json({ a: { status: {} } }) }],
  ];
  it.each(unknownCases)("%s → unknown（绝不假装能对账）", async (_label, override) => {
    const result = await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: gateway({
        "/queue": emptyQueue,
        [HISTORY]: () => Response.json({}),
        ...override,
      }) as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    expect(result.state).toBe("unknown");
  });

  it("历史窗口已满且最旧条目比提交时刻新 → unknown（窗口可能已把它挤出）", async () => {
    const entries = Object.fromEntries(
      Array.from({ length: 3 }, (_, i) => [`h${i}`, historyEntry("other", 5_000 + i)]),
    );
    const deps = (sinceMs: number) => ({
      fetchImpl: gateway({
        "/queue": emptyQueue,
        "/history?max_items=3": () => Response.json(entries),
      }) as unknown as typeof fetch,
      historyMaxItems: 3,
      sinceMs,
    });
    expect((await reconcileComfySubmission("http://gw.test", "cnd_1", deps(4_000))).state).toBe(
      "unknown",
    );
    // 窗口最旧条目早于提交时刻：窗口覆盖了提交之后的全部历史，可以断定 absent。
    expect((await reconcileComfySubmission("http://gw.test", "cnd_1", deps(6_000))).state).toBe(
      "absent",
    );
  });

  it("只发 GET，不向网关 POST", async () => {
    const fetchImpl = gateway({ "/queue": emptyQueue, [HISTORY]: () => Response.json({}) });
    await reconcileComfySubmission("http://gw.test", "cnd_1", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      historyMaxItems: 50,
    });
    for (const call of fetchImpl.mock.calls) {
      expect((call as unknown as [unknown, RequestInit?])[1]?.method ?? "GET").toBe("GET");
    }
  });
});

describe("regression: ComfyUI轮询结果保留远端终态分类（2026-10-16）", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it.each(["failed", "pending"] as const)("%s 保留原作业号且不重提", async (state) => {
    vi.useFakeTimers();
    let submissions = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/prompt")) {
          submissions++;
          return Response.json({ prompt_id: "prompt-1" });
        }
        if (url.endsWith("/history/prompt-1")) {
          if (state === "pending") {
            vi.setSystemTime(Date.now() + 21 * 60_000);
            return Response.json({});
          }
          return Response.json({
            "prompt-1": {
              status: {
                status_str: "error",
                messages: [
                  [
                    "execution_error",
                    {
                      node_id: "131",
                      node_type: "MiniMaxH3ImageToVideo",
                      exception_message: "out of memory",
                    },
                  ],
                ],
              },
            },
          });
        }
        if (url.endsWith("/free")) return Response.json({});
        throw new Error("unexpected_mock_request");
      }),
    );
    const outcome = runComfyJob(
      "http://workflow.test",
      JSON.stringify(h3VideoGraph),
      GenerationIntentSchema.parse({
        modality: "video",
        content: { text: "move" },
        durationSec: 5,
      }),
    ).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(1501);
    const error = await outcome;

    expect(error).toMatchObject({
      jobId: "prompt-1",
      code: state === "failed" ? "remote_generation_failed" : "remote_result_pending",
      retry: {
        retry: false,
        nextAction: state === "failed" ? "inspect_failure" : "recover_remote",
      },
    });
    if (state === "failed") expect((error as Error).message).toContain("out of memory");
    expect(submissions).toBe(1);
  });
});
