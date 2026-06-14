import { type GenerationIntent, GenerationIntentSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type ComfyGraph,
  analyzeComfyWorkflow,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  inputContractFromComfy,
} from "../comfy.js";
import { project } from "../project.js";

/* Fixtures mirror the structure of the real sample workflows (LTX23 i2v,

const videoGraph: ComfyGraph = {
  "10": {
    class_type: "LoadImage",
    inputs: { image: "placeholder.png" },
    _meta: { title: "Load Image" },
  },
  "14": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old prompt", clip: ["8", 0] },
    _meta: { title: "CLIP Text Encode (正向)" },
  },
  "15": {
    class_type: "CLIPTextEncode",
    inputs: { text: "blurry", clip: ["8", 0] },
    _meta: { title: "CLIP Text Encode (负向)" },
  },
  "29": {
    class_type: "SamplerCustom",
    inputs: { noise_seed: 666, cfg: 1 },
    _meta: { title: "SamplerCustom" },
  },
  "38": { class_type: "INTConstant", inputs: { value: 5 }, _meta: { title: "秒数" } },
  "39": { class_type: "INTConstant", inputs: { value: 25 }, _meta: { title: "帧率" } },
  "110": {
    class_type: "SaveVideo",
    inputs: { filename_prefix: "OUT", video: ["72", 0] },
    _meta: { title: "Save Video" },
  },
};

const imageGraph: ComfyGraph = {
  "76": { class_type: "LoadImage", inputs: { image: "a.jpg" }, _meta: { title: "加载图像" } },
  "108": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old", clip: ["107", 0] },
    _meta: { title: "CLIP Text Encode (Positive Prompt)" },
  },
  "109": {
    class_type: "CLIPTextEncode",
    inputs: { text: "", clip: ["107", 0] },
    _meta: { title: "CLIP Text Encode (Negative Prompt)" },
  },
  "146": {
    class_type: "KSampler",
    inputs: { seed: 78167732033287, steps: 6 },
    _meta: { title: "K采样器" },
  },
  "164": { class_type: "LoadImage", inputs: { image: "b.jpg" }, _meta: { title: "加载图像" } },
  "179": { class_type: "LoadImage", inputs: { image: "c.jpg" }, _meta: { title: "加载图像" } },
  "195": {
    class_type: "SaveImage",
    inputs: { filename_prefix: "ComfyUI" },
    _meta: { title: "保存图像" },
  },
};

describe("analyzeComfyWorkflow — auto-detect injection points", () => {
  it("video i2v: single image, positive/negative, seconds, seed, SaveVideo", () => {
    expect(analyzeComfyWorkflow(videoGraph)).toEqual({
      kind: "video",
      imagePaths: ["10.inputs.image"],
      promptPath: "14.inputs.text",
      negativePath: "15.inputs.text",
      durationPath: "38.inputs.value",
      seedPaths: ["29.inputs.noise_seed"],
      outputNodeId: "110",
    });
  });

  it("image: three reference LoadImage nodes in ascending id order, SaveImage", () => {
    const m = analyzeComfyWorkflow(imageGraph);
    expect(m.kind).toBe("image");
    expect(m.imagePaths).toEqual(["76.inputs.image", "164.inputs.image", "179.inputs.image"]);
    expect(m.promptPath).toBe("108.inputs.text");
    expect(m.seedPaths).toEqual(["146.inputs.seed"]);
    expect(m.outputNodeId).toBe("195");
  });
});

describe("inputContractFromComfy — capacity follows LoadImage count", () => {
  it("image workflow accepts up to 3 references", () => {
    const c = inputContractFromComfy(analyzeComfyWorkflow(imageGraph));
    expect(c.slots[0]?.max).toBe(3);
  });

  it("projecting 5 refs onto the 3-image workflow caps to 3", () => {
    const intent: GenerationIntent = GenerationIntentSchema.parse({
      modality: "image",
      content: { text: "hero" },
      material: ["a", "b", "c", "d", "e"].map((v) => ({ role: "identity_ref", value: v })),
    });
    const r = project(intent, inputContractFromComfy(analyzeComfyWorkflow(imageGraph)));
    expect(r.payload.images).toEqual(["a", "b", "c"]);
  });
});

describe("applyWorkflowInputs — inject without mutating the original", () => {
  it("sets prompt, image names, duration and seed at the detected paths", () => {
    const m = analyzeComfyWorkflow(videoGraph);
    const out = applyWorkflowInputs(videoGraph, m, {
      prompt: "a girl smiles",
      imageNames: ["uploaded_xyz.png"],
      durationSec: 8,
      seed: 42,
    });
    expect(out["14"]?.inputs.text).toBe("a girl smiles");
    expect(out["10"]?.inputs.image).toBe("uploaded_xyz.png");
    expect(out["38"]?.inputs.value).toBe(8);
    expect(out["29"]?.inputs.noise_seed).toBe(42);
    // original untouched
    expect(videoGraph["14"]?.inputs.text).toBe("old prompt");
  });

  it("assigns multiple uploaded images to their LoadImage nodes in order", () => {
    const m = analyzeComfyWorkflow(imageGraph);
    const out = applyWorkflowInputs(imageGraph, m, { imageNames: ["x.png", "y.png", "z.png"] });
    expect(out["76"]?.inputs.image).toBe("x.png");
    expect(out["164"]?.inputs.image).toBe("y.png");
    expect(out["179"]?.inputs.image).toBe("z.png");
  });
});

describe("extractComfyOutput + comfyViewUrl — read the result file", () => {
  const history = {
    "prompt-1": {
      status: { status_str: "success", completed: true },
      outputs: {
        "110": { videos: [{ filename: "OUT_00001.mp4", subfolder: "", type: "output" }] },
      },
    },
  };

  it("reads the output node's media ref", () => {
    const ref = extractComfyOutput(history, "prompt-1", "110");
    expect(ref).toEqual({ filename: "OUT_00001.mp4", subfolder: "", type: "output" });
  });

  it("builds a /view url", () => {
    const ref = extractComfyOutput(history, "prompt-1", "110");
    expect(comfyViewUrl("http://host:8188/", ref!)).toBe(
      "http://host:8188/view?filename=OUT_00001.mp4&subfolder=&type=output",
    );
  });

  it("returns undefined while still running (no outputs yet)", () => {
    expect(extractComfyOutput({ "prompt-1": { status: {} } }, "prompt-1", "110")).toBeUndefined();
  });
});
