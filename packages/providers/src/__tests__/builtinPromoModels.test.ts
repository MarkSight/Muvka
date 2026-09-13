import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";

function provider(id: string) {
  const value = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`provider_missing:${id}`);
  return value;
}

describe("promo video provider declarations", () => {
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
    // Replaces the fictional [6,10,15]/1080P H3 assertion with the official
    // 2026-09-06 v2 contract: integer seconds 4..15, resolutions 768P/2K.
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
    // H3 Max is not an equivalent multi-ref fallback — never declare it as one.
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
    // 2.0 keeps its own model id — services are never cross-assembled.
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
  });
});
