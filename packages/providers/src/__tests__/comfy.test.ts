import { type GenerationIntent, GenerationIntentSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type ComfyGraph,
  analyzeComfyWorkflow,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  framesForDuration,
  inputContractFromComfy,
} from "../comfy.js";
import { project } from "../project.js";

/* Fixtures mirror the structure of real sample workflows without depending on
   local reference files. */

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
  it("video i2v: single image, positive/negative, seconds, fps, seed, SaveVideo", () => {
    expect(analyzeComfyWorkflow(videoGraph)).toEqual({
      kind: "video",
      imagePaths: ["10.inputs.image"],
      audioPaths: [],
      promptPath: "14.inputs.text",
      negativePath: "15.inputs.text",
      durationPath: "38.inputs.value",
      fps: 25,
      dimensionPaths: [],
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
  it("plain LoadImage workflow (no ladder) requires every slot filled", () => {
    const c = inputContractFromComfy(analyzeComfyWorkflow(imageGraph));
    expect(c.slots[0]?.max).toBe(3);
    expect(c.slots[0]?.min).toBe(3);
    expect(c.slots[0]?.required).toBe(true);
  });

  it("projecting 5 refs onto the 3-image workflow caps to 3", () => {
    const intent: GenerationIntent = GenerationIntentSchema.parse({
      modality: "image",
      content: { text: "hero" },
      material: ["a", "b", "c", "d", "e"].map((v) => ({ role: "identity_ref", value: v })),
    });
    const r = project(intent, inputContractFromComfy(analyzeComfyWorkflow(imageGraph)));
    expect(r.feasible).toBe(true);
    expect(r.payload.images).toEqual(["a", "b", "c"]);
  });

  it("a plain LoadImage workflow is INFEASIBLE when too few images are supplied", () => {
    const intent: GenerationIntent = GenerationIntentSchema.parse({
      modality: "image",
      content: { text: "a brand-new character" },
      material: [],
    });
    const r = project(intent, inputContractFromComfy(analyzeComfyWorkflow(imageGraph)));
    expect(r.feasible).toBe(false);
    expect(r.gaps).toContain("identity_ref");
  });
});

/* A three-reference ReferenceLatent ladder: a text-to-image
   base (108 positive / 109 negative) extended by three additive image groups,
   the sampler consuming the deepest rung. Mirrors the imported sample. */
const ladderGraph: ComfyGraph = {
  "107": { class_type: "CLIPLoader", inputs: { clip_name: "x" } },
  "108": {
    class_type: "CLIPTextEncode",
    inputs: { text: "base", clip: ["107", 0] },
    _meta: { title: "CLIP Text Encode (Positive Prompt)" },
  },
  "109": {
    class_type: "CLIPTextEncode",
    inputs: { text: "", clip: ["107", 0] },
    _meta: { title: "CLIP Text Encode (Negative Prompt)" },
  },
  "110": { class_type: "VAELoader", inputs: { vae_name: "v" } },
  "128": { class_type: "EmptyReferenceLatentImage", inputs: { width: 1280, height: 720 } },
  "197": { class_type: "UNETLoader", inputs: { unet_name: "u" } },
  "76": { class_type: "LoadImage", inputs: { image: "stale1.jpg" }, _meta: { title: "加载图像" } },
  "112": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["76", 0], megapixels: 1 } },
  "116": { class_type: "VAEEncode", inputs: { pixels: ["112", 0], vae: ["110", 0] } },
  "117": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["108", 0], latent: ["116", 0] },
  },
  "115": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["109", 0], latent: ["116", 0] },
  },
  "164": { class_type: "LoadImage", inputs: { image: "stale2.jpg" }, _meta: { title: "加载图像" } },
  "165": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["164", 0], megapixels: 1 } },
  "163": { class_type: "VAEEncode", inputs: { pixels: ["165", 0], vae: ["110", 0] } },
  "166": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["117", 0], latent: ["163", 0] },
  },
  "167": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["115", 0], latent: ["163", 0] },
  },
  "179": { class_type: "LoadImage", inputs: { image: "stale3.jpg" }, _meta: { title: "加载图像" } },
  "176": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["179", 0], megapixels: 1 } },
  "178": { class_type: "VAEEncode", inputs: { pixels: ["176", 0], vae: ["110", 0] } },
  "180": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["166", 0], latent: ["178", 0] },
  },
  "182": {
    class_type: "ReferenceLatent",
    inputs: { conditioning: ["167", 0], latent: ["178", 0] },
  },
  "146": {
    class_type: "KSampler",
    inputs: {
      seed: 5,
      steps: 6,
      model: ["197", 0],
      positive: ["180", 0],
      negative: ["182", 0],
      latent_image: ["128", 0],
    },
    _meta: { title: "K采样器" },
  },
  "104": { class_type: "VAEDecode", inputs: { samples: ["146", 0], vae: ["110", 0] } },
  "195": { class_type: "SaveImage", inputs: { images: ["104", 0] }, _meta: { title: "保存图像" } },
};

describe("ReferenceLatent ladder — one workflow, 0..N images", () => {
  it("detects the by-count conditioning chains and per-group loaders", () => {
    const chain = analyzeComfyWorkflow(ladderGraph).referenceChain;
    expect(chain?.samplerNodeId).toBe("146");
    expect(chain?.positiveByCount).toEqual(["108", "117", "166", "180"]);
    expect(chain?.negativeByCount).toEqual(["109", "115", "167", "182"]);
    expect(chain?.imageLoaders).toEqual(["76", "164", "179"]);
  });

  it("a ladder workflow makes references OPTIONAL (text→image at 0 images)", () => {
    const c = inputContractFromComfy(analyzeComfyWorkflow(ladderGraph));
    expect(c.slots[0]?.required).toBe(false);
    expect(c.slots[0]?.min).toBe(0);
    expect(c.slots[0]?.max).toBe(3);
  });

  it("0 images → pure text→image: sampler on the base, all groups pruned", () => {
    const m = analyzeComfyWorkflow(ladderGraph);
    const out = applyWorkflowInputs(ladderGraph, m, { prompt: "a hero", imageNames: [], seed: 9 });
    expect(out["146"]?.inputs.positive).toEqual(["108", 0]);
    expect(out["146"]?.inputs.negative).toEqual(["109", 0]);
    expect(out["108"]?.inputs.text).toBe("a hero");
    expect(out["146"]?.inputs.seed).toBe(9);
    for (const id of ["76", "164", "179", "112", "116", "117", "115", "166", "180"]) {
      expect(out[id]).toBeUndefined();
    }
    expect(out["195"]).toBeDefined();
  });

  it("2 images → group1+2 only: sampler on rung 2, third group pruned", () => {
    const m = analyzeComfyWorkflow(ladderGraph);
    const out = applyWorkflowInputs(ladderGraph, m, { imageNames: ["one.png", "two.png"] });
    expect(out["146"]?.inputs.positive).toEqual(["166", 0]);
    expect(out["146"]?.inputs.negative).toEqual(["167", 0]);
    expect(out["76"]?.inputs.image).toBe("one.png");
    expect(out["164"]?.inputs.image).toBe("two.png");
    expect(out["179"]).toBeUndefined();
    expect(out["180"]).toBeUndefined();
  });

  it("3 images → full ladder, all references injected", () => {
    const m = analyzeComfyWorkflow(ladderGraph);
    const out = applyWorkflowInputs(ladderGraph, m, { imageNames: ["a.png", "b.png", "c.png"] });
    expect(out["146"]?.inputs.positive).toEqual(["180", 0]);
    expect(out["76"]?.inputs.image).toBe("a.png");
    expect(out["164"]?.inputs.image).toBe("b.png");
    expect(out["179"]?.inputs.image).toBe("c.png");
  });

  it("ladder workflow is feasible with zero references", () => {
    const intent: GenerationIntent = GenerationIntentSchema.parse({
      modality: "image",
      content: { text: "a brand-new character" },
      material: [],
    });
    const r = project(intent, inputContractFromComfy(analyzeComfyWorkflow(ladderGraph)));
    expect(r.feasible).toBe(true);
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

  it("injects the negative prompt at the detected negative CLIP node", () => {
    const m = analyzeComfyWorkflow(videoGraph);
    const out = applyWorkflowInputs(videoGraph, m, {
      prompt: "a girl smiles",
      negativePrompt: "no 3D render, no anime",
    });
    expect(out["15"]?.inputs.text).toBe("no 3D render, no anime");
    // original untouched
    expect(videoGraph["15"]?.inputs.text).toBe("blurry");
  });
});

/* A latent-video graph (Hunyuan/Wan style): EmptyHunyuanLatentVideo carries the
   output width/height AND the frame `length`; a separate fps node and seconds
   node coexist. Exercises pixel-size replacement + sec→frame conversion. */
const latentVideoGraph: ComfyGraph = {
  "5": {
    class_type: "EmptyHunyuanLatentVideo",
    inputs: { width: 1280, height: 720, length: 25, batch_size: 1 },
    _meta: { title: "Empty Hunyuan Latent Video" },
  },
  "6": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old", clip: ["1", 0] },
    _meta: { title: "Positive Prompt" },
  },
  "30": { class_type: "INTConstant", inputs: { value: 3 }, _meta: { title: "秒数" } },
  "31": { class_type: "INTConstant", inputs: { value: 16 }, _meta: { title: "帧率" } },
  "40": {
    class_type: "KSampler",
    inputs: { seed: 1, latent_image: ["5", 0] },
    _meta: { title: "KSampler" },
  },
  "50": {
    class_type: "SaveVideo",
    inputs: { filename_prefix: "OUT", video: ["40", 0] },
    _meta: { title: "Save Video" },
  },
};

describe("framesForDuration — ComfyUI 4n+1 latent frame rule", () => {
  it("5s @16fps → 81 (Wan default), 3s @24fps → 73, 1s @24fps → 25", () => {
    expect(framesForDuration(5, 16)).toBe(81);
    expect(framesForDuration(3, 24)).toBe(73);
    expect(framesForDuration(1, 24)).toBe(25);
  });

  it("snaps non-aligned products to the nearest 4n+1 and never goes below 1", () => {
    // 2 * 15 = 30 → nearest 4n+1 is 29
    expect(framesForDuration(2, 15)).toBe(29);
    expect(framesForDuration(0, 24)).toBe(1);
    // a fps of 0 falls back to the default rather than producing 1 frame
    expect(framesForDuration(2, 0)).toBe(framesForDuration(2, 24));
  });
});

describe("pixel size + frame length — detection and injection", () => {
  it("detects width/height, the latent length, fps and the seconds node", () => {
    const m = analyzeComfyWorkflow(latentVideoGraph);
    expect(m.dimensionPaths).toEqual([{ width: "5.inputs.width", height: "5.inputs.height" }]);
    expect(m.frameLengthPath).toBe("5.inputs.length");
    expect(m.durationPath).toBe("30.inputs.value");
    expect(m.fps).toBe(16);
  });

  it("replaces sample pixels with project dims and converts seconds→frames", () => {
    const m = analyzeComfyWorkflow(latentVideoGraph);
    const out = applyWorkflowInputs(latentVideoGraph, m, {
      prompt: "a hero",
      width: 720,
      height: 1280,
      durationSec: 3,
    });
    expect(out["5"]?.inputs.width).toBe(720);
    expect(out["5"]?.inputs.height).toBe(1280);
    expect(out["5"]?.inputs.length).toBe(framesForDuration(3, 16)); // 49
    expect(out["30"]?.inputs.value).toBe(3); // seconds node still gets raw seconds
    // original untouched
    expect(latentVideoGraph["5"]?.inputs.width).toBe(1280);
    expect(latentVideoGraph["5"]?.inputs.length).toBe(25);
  });

  it("seconds-only workflow (no length node) still receives raw seconds", () => {
    const m = analyzeComfyWorkflow(videoGraph);
    expect(m.frameLengthPath).toBeUndefined();
    const out = applyWorkflowInputs(videoGraph, m, { durationSec: 8 });
    expect(out["38"]?.inputs.value).toBe(8);
  });
});

describe("negative prompt — end to end through the projector", () => {
  it("forwards content.negative to payload when the workflow has a negative node", () => {
    const contract = inputContractFromComfy(analyzeComfyWorkflow(videoGraph));
    expect(contract.scalarFields.negative).toBe("negative");
    const intent = GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "a shot", negative: "no 3D render, no CGI" },
    });
    expect(project(intent, contract).payload.negative).toBe("no 3D render, no CGI");
  });

  it("never emits a negative key for a workflow with no negative CLIP node", () => {
    const noNegGraph: ComfyGraph = {
      "1": {
        class_type: "CLIPTextEncode",
        inputs: { text: "old", clip: ["8", 0] },
        _meta: { title: "CLIP Text Encode (Positive Prompt)" },
      },
      "2": {
        class_type: "KSampler",
        inputs: { positive: ["1", 0], negative: ["1", 0] },
        _meta: { title: "KSampler" },
      },
      "3": { class_type: "SaveImage", inputs: { images: ["2", 0] }, _meta: { title: "Save" } },
    };
    const contract = inputContractFromComfy(analyzeComfyWorkflow(noNegGraph));
    expect(contract.scalarFields.negative).toBe("");
    const intent = GenerationIntentSchema.parse({
      modality: "image",
      content: { text: "a shot", negative: "no 3D render" },
    });
    expect(project(intent, contract).payload).not.toHaveProperty("negative");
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
