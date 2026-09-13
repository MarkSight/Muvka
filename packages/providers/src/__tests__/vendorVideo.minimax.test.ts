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
    // The official V2 contract defines no audio switch for H3 — the field must
    // never appear, not even as false, so the provider keeps its native audio.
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
    // FL2VA frames stay legal for H3-Max.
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
    // v1 keeps the flat prompt body, not content[].
    expect(v1.prompt).toBe("A calm sea at dusk");
    expect("content" in v1).toBe(false);
  });
});
