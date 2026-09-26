/**
 * MiniMax V2（H3 / H3-Max）请求编译守护。
 *
 * 守护的契约：H3 的 V2 body 是 `{ model, content[], duration, resolution, ratio }`；
 * 官方契约没有音频开关，所以 `generate_audio` 连 `false` 都不许出现（模型保持原生音频）；
 * `content[]` 顺序是 text → 首/尾帧（按输入顺序）→ 参考图/视频/音频，各带 role；
 * Ref2VA 上限 9 图 / 12 混合、帧与参考互斥、H3-Max 不收多模态参考但首尾帧合法；
 * v1 模型继续走扁平 `prompt` body，与旧版本字节兼容。
 * fixture 的 URL、`requestKey` 与 prompt 都是固定字面量，无网络与时钟依赖。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-018 MiniMax H3 优先合同）
 */
import { describe, expect, it } from "vitest";
import { buildHailuoBody, buildHailuoV2Body, validateVendorVideoParams } from "../vendorVideo.js";

const base = {
  modelName: "MiniMax-H3",
  prompt: "A calm sea at dusk",
  requestKey: "req-1",
  generateAudio: true,
};

describe("MiniMax V2 request compilation (T012, D-018)", () => {
  it("compiles the text-mode golden body with no audio switch", () => {
    const body = buildHailuoV2Body({
      ...base,
      durationSec: 8,
      resolution: "768P",
      aspect: "16:9",
    });
    expect(body).toEqual({
      model: "MiniMax-H3",
      content: [{ type: "text", text: "A calm sea at dusk" }],
      duration: 8,
      resolution: "768P",
      ratio: "16:9",
    });
    // 官方 V2 契约没有 H3 的音频开关：这个字段不得出现，连 false 都不行，
    // 模型才能保持原生音频。
    expect("generate_audio" in body).toBe(false);
  });

  it("compiles FL2VA first/last frame roles in input order", () => {
    const body = buildHailuoV2Body({
      ...base,
      firstFrame: "https://media.test/first.png",
      lastFrame: "https://media.test/last.png",
      durationSec: 6,
      resolution: "2K",
      aspect: "adaptive",
    });
    expect(body.content).toEqual([
      { type: "text", text: "A calm sea at dusk" },
      {
        type: "image_url",
        image_url: { url: "https://media.test/first.png" },
        role: "first_frame",
      },
      { type: "image_url", image_url: { url: "https://media.test/last.png" }, role: "last_frame" },
    ]);
  });

  it("compiles Ref2VA image/video/audio references with roles", () => {
    const body = buildHailuoV2Body({
      ...base,
      referenceImages: [
        { url: "https://media.test/a.png", role: "reference_image" },
        { url: "https://media.test/b.png", role: "reference_image" },
      ],
      referenceVideos: [{ url: "https://media.test/clip.mp4" }],
      referenceAudios: [{ url: "https://media.test/voice.wav" }],
      durationSec: 10,
      resolution: "768P",
      aspect: "adaptive",
    });
    expect(body.content).toEqual([
      { type: "text", text: "A calm sea at dusk" },
      {
        type: "image_url",
        image_url: { url: "https://media.test/a.png" },
        role: "reference_image",
      },
      {
        type: "image_url",
        image_url: { url: "https://media.test/b.png" },
        role: "reference_image",
      },
      {
        type: "video_url",
        video_url: { url: "https://media.test/clip.mp4" },
        role: "reference_video",
      },
      {
        type: "audio_url",
        audio_url: { url: "https://media.test/voice.wav" },
        role: "reference_audio",
      },
    ]);
  });

  it("enforces the Ref2VA matrix before serialisation", () => {
    const tenImages = Array.from({ length: 10 }, (_, index) => ({
      url: `https://media.test/${index}.png`,
      role: "reference_image",
    }));
    expect(() =>
      validateVendorVideoParams("minimax_video", {
        ...base,
        referenceImages: tenImages,
        durationSec: 6,
        resolution: "768P",
        aspect: "adaptive",
      }),
    ).toThrow(/at most 9 image/);

    const overMixed = [
      ...Array.from({ length: 9 }, (_, index) => ({
        url: `https://media.test/i${index}.png`,
        role: "reference_image",
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        url: `https://media.test/v${index}.mp4`,
        role: "reference_video",
      })),
      { url: "https://media.test/extra.wav", role: "reference_audio" },
    ];
    const images = overMixed.slice(0, 9);
    const videos = overMixed.slice(9, 12);
    const audios = overMixed.slice(12);
    expect(() =>
      validateVendorVideoParams("minimax_video", {
        ...base,
        referenceImages: images,
        referenceVideos: videos,
        referenceAudios: audios,
        durationSec: 6,
        resolution: "768P",
        aspect: "adaptive",
      }),
    ).toThrow(/at most 12 mixed/);

    expect(() =>
      validateVendorVideoParams("minimax_video", {
        ...base,
        firstFrame: "https://media.test/first.png",
        referenceImages: [{ url: "https://media.test/ref.png", role: "reference_image" }],
        durationSec: 6,
        resolution: "768P",
        aspect: "adaptive",
      }),
    ).toThrow(/cannot be combined/);
  });

  it("keeps H3-Max free of multimodal references while allowing FL2VA frames", () => {
    expect(() =>
      validateVendorVideoParams("minimax_video", {
        ...base,
        modelName: "MiniMax-H3-Max",
        referenceImages: [{ url: "https://media.test/ref.png", role: "reference_image" }],
        durationSec: 8,
        resolution: "768P",
        aspect: "16:9",
      }),
    ).toThrow(/accepts only explicit first\/last frame inputs/);
    // H3-Max 仍接受 FL2VA 的首尾帧。
    expect(() =>
      validateVendorVideoParams("minimax_video", {
        ...base,
        modelName: "MiniMax-H3-Max",
        firstFrame: "https://media.test/first.png",
        durationSec: 8,
        resolution: "480P",
        aspect: "16:9",
      }),
    ).not.toThrow();
  });

  it("routes H3 and H3-Max through the V2 body and keeps v1 models byte-compatible", () => {
    const h3Max = buildHailuoBody({
      ...base,
      modelName: "MiniMax-H3-Max",
      durationSec: 8,
      resolution: "480P",
      aspect: "16:9",
    });
    expect(h3Max.model).toBe("MiniMax-H3-Max");
    expect(Array.isArray(h3Max.content)).toBe(true);
    const v1 = buildHailuoBody({
      ...base,
      modelName: "MiniMax-Hailuo-2.3",
      durationSec: 6,
      resolution: "768P",
      aspect: "16:9",
    });
    // v1 继续用扁平的 prompt body，没有 content[]。
    expect(v1.prompt).toBe("A calm sea at dusk");
    expect("content" in v1).toBe(false);
  });
});
