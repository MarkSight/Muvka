import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComfyGraph } from "@markartland/providers";
import { GenerationIntentSchema } from "@markartland/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runComfyJob } from "./comfyClient";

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

describe("runComfyJob", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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

    expect(uploadSignal).toBeUndefined();
    expect(promptSignal).toBe(controller.signal);
    expect(historySignal).toBe(controller.signal);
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
});
