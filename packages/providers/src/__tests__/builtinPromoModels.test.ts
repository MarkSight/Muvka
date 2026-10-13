/**
 * 内置 provider 的促销与视频模型声明守护（MiniMax/Hailuo、Seedance、ComfyUI 本地模型）。
 *
 * 守护的契约：`BUILTIN_PROVIDERS` 里这些条目的 `modelName`、时长集、分辨率集、
 * 参考图上限、音频与负面提示词开关改动即报红；`hailuo-minimax` 与 `comfyui` 的前两条
 * 声明按整对象 JSON 比对；H3 走官方 2026-09-06 的 v2 契约（4..15 整秒、768P/2K），
 * H3-Max 不作为多参考图回退项声明。
 *
 * 为何用整对象 JSON 比对而不是字段级断言：这些声明是发布出去的能力契约，多一个字段
 * 都会改变可选项与提交参数，整对象比对能把新增字段一并纳入守护。
 * 来源：D-020；`packages/providers/src/builtin.ts`。
 */
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";

function provider(id: string) {
  const value = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`provider_missing:${id}`);
  return value;
}

describe("promo video provider declarations", () => {
  it("declares the studio Qwen text connection and the requested local endpoints", () => {
    expect(provider("qwen-studio")).toMatchObject({
      defaultConcurrency: 1,
      transport: "openai_compatible",
      endpoints: { baseUrl: "http://192.0.2.10:8400/v1" },
      models: [
        {
          kind: "text",
          name: "Qwen3.8 27B FP8",
          modelName: "qwen",
          supportsThinking: false,
          contextWindow: 262_144,
        },
      ],
    });
    expect(provider("comfyui")).toMatchObject({
      defaultConcurrency: 2,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(provider("qwen3-tts-customvoice-local")).toMatchObject({
      defaultConcurrency: 1,
      endpoints: { baseUrl: "http://192.0.2.10:8003" },
    });
    const qwenVoices = provider("qwen3-tts-customvoice-local").models[0];
    expect(qwenVoices?.kind === "tts" ? qwenVoices.voices : []).toHaveLength(9);
  });

  it("registers the official MiniMax text provider separately from Hailuo video", () => {
    const minimax = provider("minimax");
    expect(minimax.transport).toBe("minimax");
    expect(minimax.models).toEqual([
      expect.objectContaining({
        kind: "text",
        name: "MiniMax M3",
        modelName: "minimax-m3",
        supportsThinking: true,
      }),
    ]);
    expect(provider("hailuo-minimax").transport).toBe("minimax_video");
  });

  it("names the two MiniMax connections by modality so the text and video ones never read alike", () => {
    // 2026-10-12 用户反馈：两条连接的显示名都带 MiniMax，扫一眼分不清哪条连文本、
    // 哪条连视频（点「拉取模型」只出 M3 的那个是文本连接）。命名成对区分后，
    // 任何一条退回只写品牌名即红。
    expect(provider("minimax").name).toBe("MiniMax Text");
    expect(provider("hailuo-minimax").name).toBe("MiniMax Video");
  });

  it("keeps the two legacy v1 Hailuo declarations byte-identical", () => {
    const models = provider("hailuo-minimax").models;
    expect(JSON.stringify(models.slice(0, 2))).toBe(
      JSON.stringify([
        {
          kind: "video",
          name: "Hailuo 2.3",
          modelName: "MiniMax-Hailuo-2.3",
          promptFormat: "first_frame",
          maxReferenceImages: 1,
          supportsAudio: false,
          durations: [6, 10],
          resolutions: ["768P", "1080P"],
        },
        {
          kind: "video",
          name: "Hailuo 02",
          modelName: "MiniMax-Hailuo-02",
          promptFormat: "first_last_frame",
          maxReferenceImages: 2,
          supportsAudio: false,
          durations: [6, 10],
          resolutions: ["512P", "768P", "1080P"],
        },
      ]),
    );
  });

  it("declares cloud MiniMax-H3 on the v2 contract boundary (4-15s, 768P/2K)", () => {
    // 2026-09-06 按官方 v2 契约替换原先与官方不符的 [6,10,15]/1080P 断言：
    // 时长是 4..15 的整秒，分辨率只有 768P/2K。
    const models = provider("hailuo-minimax").models;
    expect(models).toContainEqual({
      kind: "video",
      name: "MiniMax H3",
      modelName: "MiniMax-H3",
      promptFormat: "minimax_h3_reference",
      maxReferenceImages: 9,
      supportsAudio: true,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ["768P", "2K"],
      aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    });
    // H3 Max 不是等价的多参考图回退项，不得作为回退声明进来。
    expect(models.some((model) => model.modelName.includes("H3-Max"))).toBe(false);
  });

  it("declares Seedance 2.5 separately from Seedance 2.0 and 1.5 Pro", () => {
    const models = provider("seedance-volcengine").models;
    expect(models).toContainEqual({
      kind: "video",
      name: "Seedance 2.5",
      modelName: "doubao-seedance-2-5-260628",
      promptFormat: "seedance_2",
      maxReferenceImages: 30,
      supportsAudio: true,
      supportsNegativePrompt: true,
      durations: Array.from({ length: 27 }, (_, index) => index + 4),
      resolutions: ["480p", "720p", "1080p"],
    });
    // 2.0 保留自己的 model id：不同服务的模型参数不互相拼装。
    expect(models).toContainEqual(
      expect.objectContaining({ modelName: "doubao-seedance-2-0-260128" }),
    );
    expect(models).toContainEqual(
      expect.objectContaining({ modelName: "doubao-seedance-1-5-pro-251215" }),
    );
  });

  it("adds the local LTX model without changing the existing ComfyUI declarations", () => {
    const models = provider("comfyui").models;
    expect(JSON.stringify(models.slice(0, 2))).toBe(
      JSON.stringify([
        {
          kind: "image",
          name: "ComfyUI image workflow",
          modelName: "comfyui-image",
          modes: ["text", "single_image", "multi_reference"],
          aspectRatios: ["1:1", "9:16", "16:9", "3:4", "4:3"],
        },
        {
          kind: "video",
          name: "ComfyUI video workflow",
          modelName: "comfyui-video",
          promptFormat: "first_frame",
          maxReferenceImages: 1,
          supportsAudio: false,
          durations: [5, 10],
          resolutions: ["720p", "1080p"],
        },
      ]),
    );
    expect(models).toContainEqual({
      kind: "video",
      name: "ComfyUI LTX-2.3 workflow",
      modelName: "comfyui-video-ltx",
      promptFormat: "ltx_paragraph",
      maxReferenceImages: 1,
      supportsAudio: true,
      durations: [5, 10, 15],
    });
    expect(models).toContainEqual({
      kind: "video",
      name: "ComfyUI MiniMax H3 Config A (reference)",
      modelName: "comfyui-minimax-h3-configa-ref2va",
      promptFormat: "minimax_h3_reference",
      maxReferenceImages: 9,
      supportsAudio: true,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ["768P", "2K"],
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "image",
      name: "ComfyUI Studio Qwen-Image (text-to-image)",
      modelName: "comfyui-studio-image-t2i",
      modes: ["text"],
      supportsNegativePrompt: true,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "image",
      name: "ComfyUI Studio Qwen-Image (single reference, identity lock only)",
      modelName: "comfyui-studio-image-ref1",
      modes: ["multi_reference"],
      maxReferenceImages: 1,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "image",
      name: "ComfyUI Studio Qwen-Image (dual reference, identity lock only)",
      modelName: "comfyui-studio-image-ref2",
      modes: ["multi_reference"],
      maxReferenceImages: 2,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "image",
      name: "ComfyUI Studio Qwen-Image (single reference compose, re-composes the scene from the prompt)",
      modelName: "comfyui-studio-image-compose1",
      modes: ["multi_reference"],
      maxReferenceImages: 1,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "image",
      name: "ComfyUI Studio Qwen-Image (dual reference compose, re-composes the scene from the prompt)",
      modelName: "comfyui-studio-image-compose2",
      modes: ["multi_reference"],
      maxReferenceImages: 2,
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "video",
      name: "ComfyUI MiniMax H3 Studio (image-to-video)",
      modelName: "comfyui-minimax-h3-studio-i2v",
      promptFormat: "minimax_h3_basic",
      maxReferenceImages: 1,
      supportsAudio: true,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ["480P", "768P", "2K"],
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
    expect(models).toContainEqual({
      kind: "video",
      name: "ComfyUI MiniMax H3 Studio (lipsync)",
      modelName: "comfyui-minimax-h3-studio-lipsync",
      promptFormat: "minimax_h3_basic",
      maxReferenceImages: 1,
      supportsAudio: true,
      supportsLipsync: true,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ["480P", "768P", "2K"],
      endpoints: { baseUrl: "http://192.0.2.10:8191" },
    });
  });
});
