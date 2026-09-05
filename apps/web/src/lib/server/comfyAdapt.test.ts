import type { ComfyGraph } from "@markartland/providers";
import { describe, expect, it } from "vitest";
import { buildComfyAdaptMeta } from "./comfyAdapt";

const ltxWorkflowGraph: ComfyGraph = {
  "3": {
    class_type: "LoadImage",
    inputs: { image: "gameplay.png" },
    _meta: { title: "LoadImage (single reference)" },
  },
  "4": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old positive", clip: ["1", 0] },
    _meta: { title: "LTX positive prompt" },
  },
  "5": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old negative", clip: ["1", 0] },
    _meta: { title: "LTX negative prompt" },
  },
  "8": {
    class_type: "EmptyLTXVLatentVideo",
    inputs: { width: 1280, height: 704, length: ["7", 0] },
    _meta: { title: "LTX latent video" },
  },
  "9": { class_type: "LTXVEmptyLatentAudio", inputs: {} },
  "10": { class_type: "LTXVAudioVAEDecode", inputs: { audio: ["9", 0] } },
  "12": {
    class_type: "SaveVideo",
    inputs: { video: ["11", 0], audio: ["10", 0] },
    _meta: { title: "LTX SaveVideo" },
  },
};

const h3FirstFrameWorkflowGraph: ComfyGraph = {
  "1": { class_type: "MiniMaxH3ImageToVideo", inputs: { prompt: "prompt" } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
};

describe("buildComfyAdaptMeta", () => {
  it("persists deterministic injection mapping and recognizes native LTX audio", () => {
    const meta = buildComfyAdaptMeta(ltxWorkflowGraph);
    expect(meta.source).toBe("heuristic");
    expect(meta.supportsAudio).toBe(true);
    expect(meta.mapping).toMatchObject({
      promptPath: "4.inputs.text",
      negativePromptPath: "5.inputs.text",
      imagePaths: ["3.inputs.image"],
      durationPath: "8.inputs.length",
      outputNodeId: "12",
    });
  });

  it("classifies a first-frame workflow by its deterministic SaveImage output", () => {
    const meta = buildComfyAdaptMeta(h3FirstFrameWorkflowGraph);
    expect(meta.kind).toBe("image");
    expect(meta.mapping.outputNodeId).toBe("2");
  });
});
