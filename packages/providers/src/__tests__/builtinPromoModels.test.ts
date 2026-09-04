import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";

function provider(id: string) {
  const value = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`provider_missing:${id}`);
  return value;
}

describe("promo video provider declarations", () => {
  it("adds Hailuo H3 without changing the two existing Hailuo declarations", () => {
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
    expect(models).toContainEqual({
      kind: "video",
      name: "Hailuo H3",
      modelName: "MiniMax-Hailuo-H3",
      promptFormat: "minimax_h3_reference",
      maxReferenceImages: 9,
      supportsAudio: true,
      durations: [6, 10, 15],
      resolutions: ["768P", "1080P", "2K"],
      aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    });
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
      frameStep: 8,
      dimensionMultiple: 32,
    });
    expect(models).toContainEqual({
      kind: "video",
      name: "ComfyUI MiniMax H3 (reference)",
      modelName: "comfyui-minimax-h3-ref2va",
      promptFormat: "minimax_h3_reference",
      maxReferenceImages: 9,
      supportsAudio: true,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ["768P", "2K"],
      endpoints: { baseUrl: "http://127.0.0.1:8189" },
    });
  });
});
