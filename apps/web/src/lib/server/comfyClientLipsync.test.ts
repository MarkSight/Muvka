/**
 * H3 口型图（`studio_video_lipsync_h3`）的音频接线守卫（D-305 B-305-slot）。
 *
 * 为什么单列：D-305 提示「轨主路径的音频角色能否落到 AddGuide 边槽未验证」。这里用真实工作流 JSON，
 * 只替换 ComfyUI 的 HTTP 面，锁定：意图里的 `audio_follow` 素材被上传，并写进 `LoadAudio.audio`，
 * `MiniMaxH3AddGuide.audio` 的边保持连着；没带音频时（注入端「没给值就删边」）边被摘掉而不是带着样音提交。
 * 规格：
 *   1. 首帧 + audio_follow：上传两份文件，LoadAudio.audio 为音频的上传名，LoadImage.image 为首帧的上传名，AddGuide.audio 仍指向 LoadAudio。
 *   2. 首帧缺音频：AddGuide 不再带 audio 边（不拿模板自带的样音 example.wav 提交）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComfyGraph } from "@markartland/providers";
import { GenerationIntentSchema } from "@markartland/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runComfyJob } from "./comfyClient";

const workflowPath = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "providers",
  "comfy-workflows",
  "studio_video_lipsync_h3.json",
);

// 本地参考文件必须在 Data Root 内（出站策略），所以素材写进临时 Data Root。
const dataRoot = mkdtempSync(join(tmpdir(), "markartland-lipsync-root-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllGlobals());

async function submitLipsync(material: { role: string; file: string }[]) {
  const dir = mkdtempSync(join(dataRoot, "case-"));
  const uploads: string[] = [];
  let submitted: ComfyGraph | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload/image")) {
        const form = init?.body as FormData;
        const file = form.get("image") as File;
        uploads.push(file.name);
        return Response.json({ name: `up_${file.name}` });
      }
      if (url.endsWith("/prompt")) {
        submitted = JSON.parse(String(init?.body)).prompt as ComfyGraph;
        return Response.json({ prompt_id: "prompt-1" });
      }
      if (url.endsWith("/history/prompt-1")) {
        return Response.json({
          "prompt-1": {
            status: { status_str: "success" },
            outputs: { "15": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] } },
          },
        });
      }
      return Response.json({});
    }),
  );
  try {
    const items = material.map((item) => {
      const path = join(dir, item.file);
      writeFileSync(path, Buffer.from("bytes"));
      return { role: item.role, value: path };
    });
    await runComfyJob(
      "http://workflow.test",
      readFileSync(workflowPath, "utf8"),
      GenerationIntentSchema.parse({
        modality: "video",
        content: { text: "she speaks" },
        material: items,
        aspect: "9:16",
        resolution: "768P",
        durationSec: 5,
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { uploads, submitted: submitted as ComfyGraph };
}

describe("studio lipsync 音频接线", () => {
  it("首帧 + audio_follow：音频进 LoadAudio，AddGuide.audio 的边保持连着", async () => {
    const { uploads, submitted } = await submitLipsync([
      { role: "first_frame", file: "frame.png" },
      { role: "audio_follow", file: "dialogue.wav" },
    ]);

    expect(uploads.sort()).toEqual(["dialogue.wav", "frame.png"]);
    expect(submitted["22"]?.inputs.audio).toBe("up_dialogue.wav");
    expect(submitted["20"]?.inputs.image).toBe("up_frame.png");
    expect(submitted["23"]?.inputs.audio).toEqual(["22", 0]);
  });

  it("没带音频：不拿模板自带的样音提交，AddGuide 的 audio 边被摘掉", async () => {
    const { submitted } = await submitLipsync([{ role: "first_frame", file: "frame.png" }]);

    expect(submitted["23"]?.inputs.audio).toBeUndefined();
  });
});
