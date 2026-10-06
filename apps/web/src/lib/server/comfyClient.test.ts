/**
 * ComfyUI 客户端（`comfyClient.ts`）的契约回归：像素上限与 dtype 白名单、执行错误信息，
 * 以及 `runComfyJob` 的取消、超时重试与 H3 显存释放。
 *
 * 跨层：`runComfyJob` → 真实工作流 graph 与 `GenerationIntentSchema` 校验 → 被替换的 `fetch`
 * （模拟 ComfyUI 的 `/upload/image`、`/prompt`、`/history`、`/free` 四个端点）。
 * 真实依赖：Data Root 指向临时目录（`MARKARTLAND_DATA_DIR`），参考图从磁盘真实读入。
 * 替身：ComfyUI 本身；内存不足、连接失败这些真实故障用假响应与抛错构造，因此不打真实服务。
 * 时间控制：不 sleep，重试与取消都由假响应加一次性抛错驱动。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComfyGraph } from "@markartland/providers";
import { GenerationIntentSchema } from "@markartland/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comfyExecutionFailure, h3PixelCeiling, h3WeightDType, runComfyJob } from "./comfyClient";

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
  const originalDataDir = process.env.MARKARTLAND_DATA_DIR;

  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = tmpdir();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
  });

  it("does not attach cooperative task cancellation to the multipart upload body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
  it("retries a transient 'fetch failed' on submit and still sends the job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
          // 第一次：undici 风格的瞬时连接失败。
          if (promptAttempts === 1) throw new TypeError("fetch failed");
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
      ).resolves.toContain("out.mp4");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // 它在一次抖动后重试了提交，而不是把整个任务判失败。
    expect(promptAttempts).toBe(2);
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

  it("surfaces a clear Chinese connection error (not raw 'fetch failed') when the backend is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markartland-workflow-"));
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
