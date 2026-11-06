/**
 * ComfyUI workflow 检测与注入的契约测试（分析器、注入器、投影器共用一批图 fixture）。
 *
 * 守护的契约：`analyzeComfyWorkflow` 只按图结构识别提示词、加载图像/音频节点、尺寸、
 * 帧数、fps、seed 与输出节点；`applyWorkflowInputs` 返回新图、不改入参，且只写识别出的
 * 注入点；`inputContractFromComfy` 与 `project` 决定参考图数量、可选性和 `negative` 字段；
 * H3 的 17n+5 帧网格、32px 尺寸对齐与像素上限（`H3_FRAME_GRID` / `H3_MAX_PIXELS`）不放宽。
 *
 * fixture 取值：图对象按真实导出样本的节点结构手写，不读本地参考文件；节点 id、seed 与
 * 文件名都是任意固定值，只用于断言注入落点。帧数与尺寸断言（124、243、362 等）按网格
 * 公式手算，不是实测 golden；边界测试用固定步长遍历 200 个输入，无随机数与时钟依赖。
 * 来源：D-020、D-027；契约实现在 `packages/providers/src/comfy.ts`。
 */
import { readFileSync } from "node:fs";
import { type GenerationIntent, GenerationIntentSchema } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  type ComfyGraph,
  H3_FRAME_GRID,
  H3_MAX_PIXELS,
  analyzeComfyWorkflow,
  applyWorkflowInputs,
  comfyViewUrl,
  effectiveComfyDuration,
  extractComfyOutput,
  fitDimensions,
  framesForDuration,
  framesForGrid,
  inputContractFromComfy,
  parseLtxTierConfigRows,
  probeComfyWorkflow,
  serializeLtxTierConfigRows,
} from "../comfy.js";
import { project } from "../project.js";

/* 图 fixture 按真实样本的节点结构手写，不依赖本地参考文件。 */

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
  "6": {
    class_type: "INTConstant",
    inputs: { value: 49 },
    _meta: { title: "LTX frames" },
  },
  "7": {
    class_type: "SimpleMath+",
    inputs: { a: ["6", 0], b: 0 },
    _meta: { title: "LTX frame length calculation" },
  },
  "8": {
    class_type: "EmptyLTXVLatentVideo",
    inputs: { width: 1280, height: 704, length: ["7", 0] },
    _meta: { title: "LTX latent video" },
  },
  "9": { class_type: "LTXVEmptyLatentAudio", inputs: {} },
  "10": {
    class_type: "LTXVAudioVAEDecode",
    inputs: { audio: ["9", 0] },
  },
  "11": { class_type: "SamplerCustom", inputs: { noise_seed: 7 } },
  "12": {
    class_type: "SaveVideo",
    inputs: { video: ["11", 0], audio: ["10", 0] },
    _meta: { title: "LTX SaveVideo" },
  },
};

const firstLastFrameGraph: ComfyGraph = {
  "3": {
    class_type: "LoadImage",
    inputs: { image: "first.png" },
    _meta: { title: "First Frame" },
  },
  "4": {
    class_type: "LoadImage",
    inputs: { image: "last.png" },
    _meta: { title: "Last Frame" },
  },
  "5": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old prompt" },
    _meta: { title: "Positive Prompt" },
  },
  "6": { class_type: "SamplerCustom", inputs: { noise_seed: 7 } },
  "7": { class_type: "SaveVideo", inputs: { video: ["6", 0] } },
};

describe("LTX-2.3 workflow registration contract", () => {
  it("detects the single reference, both prompt paths, output and indirect duration fallback", () => {
    const mapping = analyzeComfyWorkflow(ltxWorkflowGraph);
    expect(mapping).toMatchObject({
      promptPath: "4.inputs.text",
      negativePromptPath: "5.inputs.text",
      imagePaths: ["3.inputs.image"],
      outputNodeId: "12",
      durationPath: "6.inputs.value",
    });
    expect(mapping.frameLengthPath).toBe("6.inputs.value");
  });

  it("prefers an explicit seconds node found after the LTX latent node", () => {
    const graph: ComfyGraph = {
      "23": {
        class_type: "EmptyLTXVLatentVideo",
        inputs: { width: 1280, height: 704, length: ["36", 0] },
      },
      "36": { class_type: "SimpleMath+", inputs: { a: ["38", 0], b: ["39", 0] } },
      "38": { class_type: "INTConstant", inputs: { value: 5 }, _meta: { title: "秒数" } },
      "39": { class_type: "INTConstant", inputs: { value: 25 }, _meta: { title: "帧率" } },
      "110": { class_type: "SaveVideo", inputs: { video: ["23", 0] } },
    };
    const mapping = analyzeComfyWorkflow(graph);
    expect(mapping.durationPath).toBe("38.inputs.value");
    expect(mapping.frameLengthPath).toBe("23.inputs.length");
    expect(mapping.fps).toBe(25);
  });

  it("round-trips tier configuration rows without changing their injection settings", () => {
    const rows = [
      { tier: "preview", width: 1280, height: 704, frames: 121, steps: 20, guidance: 3 },
      { tier: "master", width: 1920, height: 1056, frames: 193, steps: 30, guidance: 4 },
      { tier: "vertical", width: 704, height: 1280, frames: 121, steps: 20, guidance: 3 },
    ] as const;
    expect(parseLtxTierConfigRows(serializeLtxTierConfigRows(rows))).toEqual(rows);
  });

  it("rejects malformed tier rows instead of silently accepting invalid runtime config", () => {
    expect(() => parseLtxTierConfigRows('{"tier":"unknown"}')).toThrow(
      "LTX tier must be preview, master or vertical",
    );
    expect(() => parseLtxTierConfigRows("not-json")).toThrow("invalid LTX tier row 1");
  });

  it("records deterministic graph/mapping identity and effective frame duration", () => {
    const mapping = analyzeComfyWorkflow(videoGraph);
    expect(mapping.workflowHash).toMatch(/^stable_/);
    expect(mapping.mappingHash).toMatch(/^stable_/);
    expect(mapping.promptStage).toBe("creative_instruction");
    expect(mapping.supportedModes).toEqual(["text", "reference"]);
    expect(effectiveComfyDuration(3, mapping)).toEqual({
      frameCount: framesForGrid(3, 25),
      fps: 25,
      durationMs: Math.round((framesForGrid(3, 25) / 25) * 1000),
    });
  });

  it("does not admit a graph whose video save node is disconnected", () => {
    const broken = structuredClone(videoGraph);
    delete broken["110"];
    const probe = probeComfyWorkflow(broken);
    expect(probe.errors).toContain("output_node_missing");
    expect(probe.mapping.outputNodeId).toBeUndefined();
  });
});

describe("first/last-frame workflow role projection", () => {
  it("detects titled frame slots without relying on workflow node ids", () => {
    const mapping = analyzeComfyWorkflow(firstLastFrameGraph);
    expect(mapping.imageSlots).toEqual([
      {
        path: "3.inputs.image",
        field: "comfy_image_0",
        role: "first_frame",
        required: true,
      },
      {
        path: "4.inputs.image",
        field: "comfy_image_1",
        role: "last_frame",
        required: false,
      },
    ]);
    expect(inputContractFromComfy(mapping).slots).toMatchObject([
      { role: "first_frame", required: true, min: 1, max: 1 },
      { role: "last_frame", required: false, min: 0, max: 1 },
    ]);
  });

  it("projects first/last material by role and keeps the optional last-frame branch feasible", () => {
    const contract = inputContractFromComfy(analyzeComfyWorkflow(firstLastFrameGraph));
    const firstOnly = GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "move forward" },
      material: [{ role: "first_frame", value: "/first.png" }],
    });
    expect(project(firstOnly, contract)).toMatchObject({
      feasible: true,
      payload: { comfy_image_0: "/first.png" },
    });

    const both = GenerationIntentSchema.parse({
      ...firstOnly,
      material: [
        { role: "last_frame", value: "/last.png" },
        { role: "first_frame", value: "/first.png" },
      ],
    });
    expect(project(both, contract).payload).toMatchObject({
      comfy_image_0: "/first.png",
      comfy_image_1: "/last.png",
    });
  });

  it("does not reclassify an ordinary multi-image workflow from a partial title match", () => {
    const partial = structuredClone(firstLastFrameGraph);
    if (partial["4"]?._meta) partial["4"]._meta.title = "Reference Image";
    expect(analyzeComfyWorkflow(partial).imageSlots).toBeUndefined();
  });
});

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
    expect(analyzeComfyWorkflow(videoGraph)).toMatchObject({
      kind: "video",
      imagePaths: ["10.inputs.image"],
      audioPaths: [],
      promptPath: "14.inputs.text",
      negativePromptPath: "15.inputs.text",
      durationPath: "38.inputs.value",
      fps: 25,
      dimensionPaths: [],
      seedPaths: ["29.inputs.noise_seed"],
      outputNodeId: "110",
    });
    expect(analyzeComfyWorkflow(videoGraph).workflowHash).toMatch(/^stable_/);
    expect(analyzeComfyWorkflow(videoGraph).mappingHash).toMatch(/^stable_/);
    expect(analyzeComfyWorkflow(videoGraph).promptStage).toBe("creative_instruction");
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

/* 三参考图的 ReferenceLatent 阶梯：文生图底座（108 正向 / 109 负向）接三组
   叠加图像组，采样器取最深一级。结构与导入的样本一致。 */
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
    // 原图未被改动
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
    // 原图未被改动
    expect(videoGraph["15"]?.inputs.text).toBe("blurry");
  });
});

/* 潜空间视频图（Hunyuan/Wan 风格）：EmptyHunyuanLatentVideo 同时带输出宽高与
   帧数 `length`，fps 节点与秒数节点并存。覆盖像素尺寸替换与秒→帧换算。 */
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
    // 2 * 15 = 30，最近的 4n+1 是 29
    expect(framesForDuration(2, 15)).toBe(29);
    expect(framesForDuration(0, 24)).toBe(1);
    // fps 为 0 时退回默认帧率，而不是算成 1 帧
    expect(framesForDuration(2, 0)).toBe(framesForDuration(2, 24));
  });

  it("keeps the old default result for 4s @16fps", () => {
    expect(framesForDuration(4, 16)).toBe(65);
  });

  it("supports an LTX step of 8 for 200 deterministic inputs", () => {
    for (let i = 0; i < 200; i += 1) {
      const seconds = ((i * 37) % 601) / 10;
      const fps = 8 + ((i * 11) % 25);
      const frames = framesForDuration(seconds, fps, 8);
      expect((frames - 1) % 8).toBe(0);
      expect(frames).toBeGreaterThanOrEqual(1);
    }
  });

  it("falls back to the legacy step for invalid step values", () => {
    const legacy = framesForDuration(4, 16);
    for (const invalidStep of [0, -8, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(framesForDuration(4, 16, invalidStep)).toBe(legacy);
    }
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
    expect(out["5"]?.inputs.length).toBe(framesForDuration(3, 16)); // 49：3s @16fps 按 4n+1 取整
    expect(out["30"]?.inputs.value).toBe(3); // 秒数节点仍收到原始秒数
    // 原图未被改动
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
    expect(ref).toEqual({
      filename: "OUT_00001.mp4",
      subfolder: "",
      type: "output",
      hasNativeAudio: false,
    });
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

// ── MiniMax H3：参考图与关键帧 ─────────────────────────────────────────────────────
// H3 与检测器此前见过的 workflow 都不同：条件节点自己持有提示词与帧数，参考输入是
// 类型为 IMAGE/AUDIO 的图边（不是文件名字段），长度吸附到 17n+5 网格，模型自带原生音频。
// fixture 按导出的 API 格式图手写。

/** ComfyUI 把 Autogrow 输入展开成 `ref_images.ref_image_0` … `_8` 这样的键。 */
const h3Ref2VGraph: ComfyGraph = {
  "1": {
    class_type: "UNETLoader",
    inputs: {
      unet_name: "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
      weight_dtype: "default",
    },
  },
  "2": {
    class_type: "CLIPLoader",
    inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax" },
  },
  "3": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
  "4": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
  "5": { class_type: "LoadImage", inputs: { image: "red_superboy_on_city_roof.png" } },
  "6": { class_type: "LoadImage", inputs: { image: "mecha_dragon_lightning.png" } },
  "7": { class_type: "PrimitiveFloat", inputs: { value: 5 }, _meta: { title: "Float (Duration)" } },
  "8": {
    class_type: "ComfyMathExpression",
    inputs: {
      expression: "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17",
      "values.a": ["7", 0],
    },
  },
  "9": {
    class_type: "MiniMaxH3ReferenceToVideo",
    inputs: {
      clip: ["2", 0],
      vae: ["3", 0],
      audio_vae: ["4", 0],
      "ref_images.ref_image_0": ["5", 0],
      "ref_images.ref_image_1": ["6", 0],
      prompt: "old prompt",
      width: 1344,
      height: 768,
      length: ["8", 0],
      ref_image_size: "match",
    },
  },
  "10": { class_type: "RandomNoise", inputs: { noise_seed: 42 } },
  "11": { class_type: "BasicGuider", inputs: { model: ["1", 0], conditioning: ["9", 0] } },
  "12": {
    class_type: "BasicScheduler",
    inputs: { model: ["1", 0], scheduler: "simple", steps: 20, denoise: 1 },
  },
  "13": { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
  "14": {
    class_type: "SamplerCustomAdvanced",
    inputs: {
      noise: ["10", 0],
      guider: ["11", 0],
      sampler: ["13", 0],
      sigmas: ["12", 0],
      latent_image: ["9", 1],
    },
  },
  "15": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: ["3", 0] } },
  "16": { class_type: "VAEDecodeAudio", inputs: { samples: ["14", 1], vae: ["4", 0] } },
  "17": { class_type: "CreateVideo", inputs: { images: ["15", 0], audio: ["16", 0], fps: 24 } },
  "18": { class_type: "SaveVideo", inputs: { video: ["17", 0], filename_prefix: "H3" } },
};

const h3Fl2VGraph: ComfyGraph = {
  "1": {
    class_type: "CLIPLoader",
    inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax" },
  },
  "2": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
  "3": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
  "4": { class_type: "LoadImage", inputs: { image: "start.png" } },
  "5": { class_type: "LoadImage", inputs: { image: "end.png" } },
  "6": {
    class_type: "MiniMaxH3ImageToVideo",
    inputs: {
      clip: ["1", 0],
      vae: ["3", 0],
      prompt: "old prompt",
      width: 1344,
      height: 768,
      length: 124,
      first_frame: ["4", 0],
      last_frame: ["5", 0],
    },
  },
  "7": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
  "8": { class_type: "BasicGuider", inputs: { model: ["1", 0], conditioning: ["6", 0] } },
  "9": {
    class_type: "SamplerCustomAdvanced",
    inputs: {
      noise: ["7", 0],
      guider: ["8", 0],
      sampler: ["7", 0],
      sigmas: ["8", 0],
      latent_image: ["6", 1],
    },
  },
  "10": { class_type: "VAEDecode", inputs: { samples: ["9", 0], vae: ["2", 0] } },
  "11": { class_type: "VAEDecodeAudio", inputs: { samples: ["9", 1], vae: ["3", 0] } },
  "12": { class_type: "CreateVideo", inputs: { images: ["10", 0], audio: ["11", 0], fps: 24 } },
  "13": { class_type: "SaveVideo", inputs: { video: ["12", 0], filename_prefix: "H3" } },
};

describe("MiniMax H3 — frame grid and pixel ceiling", () => {
  it("snaps seconds onto H3's 17n+5 latent grid", () => {
    expect(framesForGrid(5, 24, H3_FRAME_GRID)).toBe(124); // 5s 约 120 帧 → 124
    expect(framesForGrid(10, 24, H3_FRAME_GRID)).toBe(243); // 10s 约 240 帧 → 243
    expect(framesForGrid(15, 24, H3_FRAME_GRID)).toBe(362); // 15s 约 360 帧 → 362
  });

  it("clamps into the trained range instead of extrapolating", () => {
    expect(framesForGrid(2, 24, H3_FRAME_GRID)).toBe(124);
    expect(framesForGrid(60, 24, H3_FRAME_GRID)).toBe(362);
  });

  it("keeps the legacy 4n+1 behaviour when a workflow declares no grid", () => {
    expect(framesForGrid(5, 24, undefined)).toBe(framesForDuration(5, 24));
    expect(framesForGrid(5, 24, undefined)).toBe(121);
  });

  it("never emits NaN for malformed duration or frame-grid inputs", () => {
    expect(
      Number.isFinite(
        framesForGrid(Number.NaN, Number.POSITIVE_INFINITY, {
          step: 0,
          offset: Number.NaN,
          min: 0,
          max: -1,
        }),
      ),
    ).toBe(true);
  });

  it("snaps to a 32px grid and shrinks to fit H3's trained pixel area", () => {
    const fit = fitDimensions(1920, 1080, 32, H3_MAX_PIXELS);
    expect(fit.width % 32).toBe(0);
    expect(fit.height % 32).toBe(0);
    expect(fit.width * fit.height).toBeLessThanOrEqual(H3_MAX_PIXELS);
  });

  it("leaves an in-range size untouched", () => {
    expect(fitDimensions(1344, 768, 32, H3_MAX_PIXELS)).toEqual({ width: 1344, height: 768 });
  });
});

describe("MiniMax H3 — detecting an omni-reference (ref2va) graph", () => {
  const mapping = analyzeComfyWorkflow(h3Ref2VGraph);

  it("takes the prompt from the H3 node, not a CLIPTextEncode", () => {
    expect(mapping.promptPath).toBe("9.inputs.prompt");
  });

  it("has no negative input: H3 is CFG-distilled", () => {
    expect(mapping.negativePromptPath).toBeUndefined();
  });

  it("owns the frame count and the seconds node behind the math chain", () => {
    expect(mapping.frameLengthPath).toBe("9.inputs.length");
    expect(mapping.durationPath).toBe("7.inputs.value");
    expect(mapping.fps).toBe(24);
  });

  it("declares H3's frame grid, pixel ceiling and native audio", () => {
    expect(mapping.frameGrid).toEqual(H3_FRAME_GRID);
    expect(mapping.dimensionStep).toBe(32);
    expect(mapping.maxPixels).toBe(H3_MAX_PIXELS);
    expect(mapping.generatesAudio).toBe(true);
    expect(mapping.h3Task).toBe("ref2va");
  });

  it("exposes the model's full reference capacity as edge slots", () => {
    expect(mapping.linkSlots?.length).toBe(9);
    expect(mapping.linkSlots?.every((slot) => slot.role === "identity_ref")).toBe(true);
    expect(mapping.linkSlots?.[0]?.path).toBe("9.inputs.ref_images.ref_image_0");
    expect(mapping.linkSlots?.[8]?.path).toBe("9.inputs.ref_images.ref_image_8");
  });

  it("reuses the loader the workflow already wires", () => {
    expect(mapping.linkSlots?.[0]?.loader).toEqual({ nodeId: "5", widgetKey: "image" });
    expect(mapping.linkSlots?.[1]?.loader).toEqual({ nodeId: "6", widgetKey: "image" });
    expect(mapping.linkSlots?.[2]?.loader).toBeUndefined();
  });

  it("does not bill H3's own loaders as generic reference images", () => {
    expect(mapping.imagePaths).toEqual([]);
    expect(mapping.outputNodeId).toBe("18");
  });

  it("advertises and consumes audio/video references only when the graph has those edges", () => {
    const multimodal = structuredClone(h3Ref2VGraph);
    const node = multimodal["9"];
    if (!node) throw new Error("h3_node_missing");
    node.inputs["ref_videos.ref_video_0"] = ["19", 0];
    node.inputs["ref_audios.ref_audio_0"] = ["20", 0];
    multimodal["19"] = { class_type: "VHS_LoadVideoPath", inputs: { video: "demo.mp4" } };
    multimodal["20"] = { class_type: "LoadAudio", inputs: { audio: "demo.wav" } };
    const multimodalMapping = analyzeComfyWorkflow(multimodal);
    expect(
      multimodalMapping.linkSlots?.find((slot) => slot.role === "motion_video")?.loader,
    ).toEqual({
      nodeId: "19",
      widgetKey: "video",
    });
    expect(
      multimodalMapping.linkSlots?.find((slot) => slot.role === "audio_follow")?.loader,
    ).toEqual({
      nodeId: "20",
      widgetKey: "audio",
    });
    const submitted = applyWorkflowInputs(multimodal, multimodalMapping, {
      linkValues: {
        "ref_videos.ref_video_0": ["https://cdn.test/clip.mp4?sig=short"],
        "ref_audios.ref_audio_0": ["drive.wav"],
      },
    });
    expect(submitted["19"]?.inputs.video).toBe("https://cdn.test/clip.mp4?sig=short");
    expect(submitted["20"]?.inputs.audio).toBe("drive.wav");

    const opaqueVideoUrl = applyWorkflowInputs(multimodal, multimodalMapping, {
      linkValues: { "ref_videos.ref_video_0": ["https://cdn.test/opaque-token"] },
    });
    expect(opaqueVideoUrl["19"]?.inputs.video).toBe("https://cdn.test/opaque-token");
  });

  it("does not advertise reference mode when a Ref2VA graph has no image edge", () => {
    const textOnly = structuredClone(h3Ref2VGraph);
    const node = textOnly["9"];
    if (!node) throw new Error("h3_node_missing");
    delete node.inputs["ref_images.ref_image_0"];
    delete node.inputs["ref_images.ref_image_1"];
    expect(analyzeComfyWorkflow(textOnly).supportedModes).toEqual(["text"]);
  });

  it("contracts every reference slot as optional, plus native audio", () => {
    const contract = inputContractFromComfy(mapping);
    const images = contract.slots.find((slot) => slot.field === "images");
    expect(images).toMatchObject({ role: "identity_ref", min: 0, max: 9, required: false });
    expect(contract.slots.find((slot) => slot.field === "style_images")?.max).toBe(9);
    expect(contract.audio).toBe(true);
    expect(contract.scalarFields.negative).toBe("");
    expect(
      GenerationIntentSchema.parse({ modality: "video", content: { text: "x" } }),
    ).toBeTruthy();
  });

  it("projects several references without inventing any", () => {
    const contract = inputContractFromComfy(mapping);
    const intent = GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "a hero shot" },
      material: [
        { role: "identity_ref", value: "/tmp/a.png" },
        { role: "identity_ref", value: "/tmp/b.png" },
      ],
    });
    const projection = project(intent, contract);
    expect(projection.feasible).toBe(true);
    expect(projection.payload.images).toEqual(["/tmp/a.png", "/tmp/b.png"]);
    expect(projection.payload.generate_audio).toBe(true);
  });
});

describe("MiniMax H3 — injecting into an omni-reference graph", () => {
  const mapping = analyzeComfyWorkflow(h3Ref2VGraph);

  it("writes prompt, frame count, size and seed onto the H3 node", () => {
    const submitted = applyWorkflowInputs(h3Ref2VGraph, mapping, {
      prompt: "a hero shot",
      durationSec: 10,
      width: 1920,
      height: 1080,
      seed: 7,
      linkValues: {
        "ref_images.ref_image_0": ["hero.png"],
        "ref_images.ref_image_1": ["mecha.png"],
      },
    });
    const node = submitted["9"];
    expect(node?.inputs.prompt).toBe("a hero shot");
    expect(node?.inputs.length).toBe(243); // 10s @24fps 按 17n+5 吸附得 243
    expect(node?.inputs.width).toBe(1344);
    expect(node?.inputs.height).toBe(736);
    expect(submitted["10"]?.inputs.noise_seed).toBe(7);
  });

  it("applies a deployment-selected lower-memory loader dtype over the workflow default", () => {
    const submitted = applyWorkflowInputs(h3Ref2VGraph, mapping, {
      h3WeightDType: "fp8_e4m3fn",
    });
    expect(submitted["1"]?.inputs.weight_dtype).toBe("fp8_e4m3fn");
  });

  it("fills wired slots in place and grafts a loader for the rest", () => {
    const submitted = applyWorkflowInputs(h3Ref2VGraph, mapping, {
      linkValues: {
        "ref_images.ref_image_0": ["hero.png"],
        "ref_images.ref_image_1": ["mecha.png"],
        "ref_images.ref_image_2": ["third.png"],
      },
    });
    expect(submitted["5"]?.inputs.image).toBe("hero.png");
    expect(submitted["6"]?.inputs.image).toBe("mecha.png");
    const grafted = submitted["9"]?.inputs["ref_images.ref_image_2"];
    expect(grafted).toEqual(["19", 0]);
    expect(submitted["19"]?.class_type).toBe("LoadImage");
    expect(submitted["19"]?.inputs.image).toBe("third.png");
  });

  it("severs unfilled slots so a template's demo images can never leak in", () => {
    const submitted = applyWorkflowInputs(h3Ref2VGraph, mapping, { prompt: "t2v only" });
    const inputs = submitted["9"]?.inputs ?? {};
    expect(inputs).not.toHaveProperty("ref_images.ref_image_0");
    expect(inputs).not.toHaveProperty("ref_images.ref_image_1");
    expect(submitted["5"]).toBeUndefined();
    expect(submitted["6"]).toBeUndefined();
    expect(submitted["9"]?.inputs.prompt).toBe("t2v only");
  });

  it("drops the seconds→frames chain it has bypassed", () => {
    const submitted = applyWorkflowInputs(h3Ref2VGraph, mapping, { durationSec: 5 });
    expect(submitted["9"]?.inputs.length).toBe(124);
    expect(submitted["8"]).toBeUndefined();
    expect(submitted["7"]).toBeUndefined();
  });

  it("repairs omitted H3 widget defaults before queueing", () => {
    const sparse = structuredClone(h3Fl2VGraph);
    const clip = sparse["1"];
    if (!clip) throw new Error("fixture_clip_missing");
    delete clip.inputs.type;
    sparse["14"] = {
      class_type: "UNETLoader",
      inputs: { unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors" },
    };
    sparse["15"] = { class_type: "KSamplerSelect", inputs: {} };
    sparse["16"] = {
      class_type: "BasicScheduler",
      inputs: { model: ["14", 0], steps: ["20", 0] },
    };
    sparse["17"] = { class_type: "PrimitiveInt", inputs: {} };
    sparse["18"] = { class_type: "PrimitiveInt", inputs: { value: 6 } };
    sparse["19"] = { class_type: "PrimitiveBoolean", inputs: { value: false } };
    sparse["20"] = {
      class_type: "ComfySwitchNode",
      inputs: { on_false: ["17", 0], on_true: ["18", 0], switch: ["19", 0] },
    };
    sparse["8"]!.inputs.model = ["14", 0];
    sparse["9"]!.inputs.sampler = ["15", 0];
    sparse["9"]!.inputs.sigmas = ["16", 0];
    sparse["12"]!.inputs = { images: ["10", 0], audio: ["11", 0] };

    const submitted = applyWorkflowInputs(sparse, analyzeComfyWorkflow(sparse), {
      durationSec: 5,
    });
    expect(submitted["1"]?.inputs.type).toBe("minimax");
    expect(submitted["14"]?.inputs.weight_dtype).toBe("default");
    expect(submitted["15"]?.inputs.sampler_name).toBe("res_multistep");
    expect(submitted["16"]?.inputs.scheduler).toBe("simple");
    expect(submitted["16"]?.inputs.denoise).toBe(1);
    expect(submitted["17"]?.inputs.value).toBe(6);
    expect(submitted["12"]?.inputs.fps).toBe(24);
    expect(submitted["13"]?.inputs.format).toBe("auto");
  });

  it("regression: legacy H3 API graph fills SaveVideo.format before queueing（2026-09-05-游戏宣传SaveVideo格式缺失.md）", () => {
    const mapping = analyzeComfyWorkflow(h3Fl2VGraph);
    const submitted = applyWorkflowInputs(h3Fl2VGraph, mapping, { durationSec: 5 });
    expect(h3Fl2VGraph["13"]?.inputs).not.toHaveProperty("format");
    expect(submitted["13"]?.inputs.format).toBe("auto");
  });
});

describe('regression: MiniMax H3 kind classification follows the actual output node（2026-09-05；analyzeComfyWorkflow forced kind:"video" for ANY graph containing an H3 conditioning node, regardless of what it actually output — mislabeling a still-frame workflow that terminates in SaveImage instead of SaveVideo/CreateVideo）', () => {
  it("classifies a first-frame-only H3 graph (SaveImage, no video output) as image", () => {
    const firstFrameOnly: ComfyGraph = structuredClone(h3Fl2VGraph);
    delete firstFrameOnly["11"];
    delete firstFrameOnly["12"];
    delete firstFrameOnly["13"];
    firstFrameOnly["14"] = {
      class_type: "SaveImage",
      inputs: { images: ["10", 0], filename_prefix: "H3-frame" },
    };
    const mapping = analyzeComfyWorkflow(firstFrameOnly);
    expect(mapping.kind).toBe("image");
    expect(mapping.outputNodeId).toBe("14");
  });

  it("still classifies the standard fl2va graph (ends in SaveVideo) as video", () => {
    expect(analyzeComfyWorkflow(h3Fl2VGraph).kind).toBe("video");
  });

  it("still classifies the standard ref2va graph (ends in SaveVideo) as video", () => {
    expect(analyzeComfyWorkflow(h3Ref2VGraph).kind).toBe("video");
  });
});

describe("MiniMax H3 — keyframe (fl2va) graphs", () => {
  const mapping = analyzeComfyWorkflow(h3Fl2VGraph);

  it("does not advertise absent first/last edges as supported modes", () => {
    const textOnly = structuredClone(h3Fl2VGraph);
    const node = textOnly["6"];
    if (!node) throw new Error("h3_node_missing");
    delete node.inputs.first_frame;
    delete node.inputs.last_frame;
    expect(analyzeComfyWorkflow(textOnly).supportedModes).toEqual(["text"]);
  });

  it("detects first/last frame edges", () => {
    expect(mapping.h3Task).toBe("fl2va");
    expect(mapping.linkSlots?.map((slot) => slot.role)).toEqual(["first_frame", "last_frame"]);
    expect(mapping.imagePaths).toEqual([]);
  });

  it("contracts both keyframes as optional single slots", () => {
    const contract = inputContractFromComfy(mapping);
    expect(contract.slots.find((slot) => slot.field === "first_frame")).toMatchObject({
      role: "first_frame",
      min: 0,
      max: 1,
      required: false,
    });
    expect(contract.slots.find((slot) => slot.field === "last_frame")?.max).toBe(1);
  });

  it("keeps a half-filled keyframe pair valid by severing the missing side", () => {
    const submitted = applyWorkflowInputs(h3Fl2VGraph, mapping, {
      linkValues: { first_frame: ["start_only.png"] },
    });
    expect(submitted["6"]?.inputs.first_frame).toEqual(["4", 0]);
    expect(submitted["4"]?.inputs.image).toBe("start_only.png");
    expect(submitted["6"]?.inputs).not.toHaveProperty("last_frame");
    expect(submitted["5"]).toBeUndefined();
  });

  it("keeps a text-to-video graph text-only when frame edges are absent", () => {
    const t2v: ComfyGraph = structuredClone(h3Fl2VGraph);
    const node = t2v["6"];
    if (node) {
      delete node.inputs.first_frame;
      delete node.inputs.last_frame;
    }
    const t2vMapping = analyzeComfyWorkflow(t2v);
    expect(t2vMapping.linkSlots).toEqual([]);
    expect(t2vMapping.supportedModes).toEqual(["text"]);
    const submitted = applyWorkflowInputs(t2v, t2vMapping, {
      linkValues: { first_frame: ["keyframe.png"] },
    });
    expect(submitted["6"]?.inputs).not.toHaveProperty("first_frame");
  });
});

describe("MiniMax H3 — studio lipsync AddGuide audio slot (2026-10-05)", () => {
  // 2026-10-05 studio 口型模板的真实形状：配音音轨挂在 AddGuide 的 audio 输入上，
  // 不是 MiniMaxH3ImageToVideo 的 autogrow 参考组。
  const h3LipsyncGraph: ComfyGraph = {
    "1": {
      class_type: "CLIPLoader",
      inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax" },
    },
    "2": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
    "4": { class_type: "LoadImage", inputs: { image: "first.png" } },
    "5": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: {
        clip: ["1", 0],
        vae: ["2", 0],
        prompt: "old prompt",
        width: 768,
        height: 1344,
        length: 124,
        first_frame: ["4", 0],
      },
    },
    "6": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
    "7": { class_type: "BasicGuider", inputs: { model: ["1", 0], conditioning: ["8", 0] } },
    "8": {
      class_type: "MiniMaxH3AddGuide",
      inputs: {
        positive: ["5", 0],
        latent: ["5", 1],
        frame_idx: 0,
        audio_vae: ["3", 0],
        audio: ["9", 0],
      },
    },
    "9": { class_type: "LoadAudio", inputs: { audio: "baked_tts.wav" } },
    "10": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["6", 0],
        guider: ["7", 0],
        sampler: ["6", 0],
        sigmas: ["6", 0],
        latent_image: ["5", 1],
      },
    },
    "11": { class_type: "VAEDecode", inputs: { samples: ["10", 0], vae: ["2", 0] } },
    "12": { class_type: "VAEDecodeAudio", inputs: { samples: ["10", 1], vae: ["3", 0] } },
    "13": { class_type: "CreateVideo", inputs: { images: ["11", 0], audio: ["12", 0], fps: 24 } },
    "14": {
      class_type: "SaveVideo",
      inputs: { video: ["13", 0], filename_prefix: "studio/video" },
    },
  };

  const mapping = analyzeComfyWorkflow(h3LipsyncGraph);

  it("exposes the AddGuide audio input as an audio_follow link slot reusing the LoadAudio", () => {
    const audioSlots = (mapping.linkSlots ?? []).filter((slot) => slot.kind === "audio");
    expect(audioSlots).toHaveLength(1);
    expect(audioSlots[0]).toMatchObject({
      path: "8.inputs.audio",
      role: "audio_follow",
      kind: "audio",
      loader: { nodeId: "9", widgetKey: "audio" },
    });
    // 音轨加载节点不算通用参考位，也不会再出现在经典 audioPaths 里。
    expect(mapping.audioPaths).toEqual([]);
  });

  it("wires a supplied driving track into the existing LoadAudio", () => {
    const submitted = applyWorkflowInputs(h3LipsyncGraph, mapping, {
      linkValues: { first_frame: ["frame.png"], audio_guide_0: ["voice.mp3"] },
    });
    expect(submitted["8"]?.inputs.audio).toEqual(["9", 0]);
    expect(submitted["9"]?.inputs.audio).toBe("voice.mp3");
    expect(submitted["5"]?.inputs.prompt).toBe("old prompt");
    expect(submitted["5"]?.inputs.first_frame).toEqual(["4", 0]);
  });

  it("severs the audio edge when no track is supplied so the baked sample cannot leak", () => {
    const submitted = applyWorkflowInputs(h3LipsyncGraph, mapping, {
      linkValues: { first_frame: ["frame.png"] },
    });
    expect(submitted["8"]?.inputs).not.toHaveProperty("audio");
  });
});

describe("applyWorkflowInputs — per-submission output file names", () => {
  // 多后端网关上同名输出会在 /view 被互相覆盖：每次提交都要给输出节点带唯一前缀（D-058）。
  const imageGraph: ComfyGraph = {
    "6": {
      class_type: "CLIPTextEncode",
      inputs: { text: "old prompt", clip: ["4", 1] },
      _meta: { title: "CLIP Text Encode (Prompt)" },
    },
    "3": { class_type: "KSampler", inputs: { seed: 1, positive: ["6", 0] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": {
      class_type: "SaveImage",
      inputs: { images: ["8", 0], filename_prefix: "studio/image" },
      _meta: { title: "Save Image" },
    },
  };

  it("gives two submissions of the same image workflow different SaveImage prefixes", () => {
    const mapping = analyzeComfyWorkflow(imageGraph);
    const first = applyWorkflowInputs(imageGraph, mapping, { outputSuffix: "task-a1" });
    const second = applyWorkflowInputs(imageGraph, mapping, { outputSuffix: "task-b2" });

    expect(first["9"]?.inputs.filename_prefix).toBe("studio/image_task-a1");
    expect(second["9"]?.inputs.filename_prefix).toBe("studio/image_task-b2");
    // 只改提交副本，模板图不变。
    expect(imageGraph["9"]?.inputs.filename_prefix).toBe("studio/image");
  });

  it("suffixes SaveVideo prefixes too", () => {
    const mapping = analyzeComfyWorkflow(videoGraph);
    const out = applyWorkflowInputs(videoGraph, mapping, { outputSuffix: "run42" });
    expect(out["110"]?.inputs.filename_prefix).toBe("OUT_run42");
    expect(videoGraph["110"]?.inputs.filename_prefix).toBe("OUT");
  });

  it("generates a distinct suffix per call when none is given", () => {
    const mapping = analyzeComfyWorkflow(imageGraph);
    const first = applyWorkflowInputs(imageGraph, mapping, {})["9"]?.inputs.filename_prefix;
    const second = applyWorkflowInputs(imageGraph, mapping, {})["9"]?.inputs.filename_prefix;

    expect(String(first)).toMatch(/^studio\/image_[A-Za-z0-9]{16}$/);
    expect(first).not.toBe(second);
  });

  it("strips unsafe suffix characters and lets an empty suffix switch injection off", () => {
    const mapping = analyzeComfyWorkflow(imageGraph);
    expect(
      applyWorkflowInputs(imageGraph, mapping, { outputSuffix: "../x y" })["9"]?.inputs
        .filename_prefix,
    ).toBe("studio/image_xy");
    expect(
      applyWorkflowInputs(imageGraph, mapping, { outputSuffix: "" })["9"]?.inputs.filename_prefix,
    ).toBe("studio/image");
  });
});

describe("Qwen-Image 2.1 合成工作流 TextEncodeQwenImage21（D-201）", () => {
  // 读已入库的真实工作流文件：探测器与注入器必须对钉住的原文成立，而不是对手写近似物。
  const load = (file: string): ComfyGraph =>
    JSON.parse(
      readFileSync(new URL(`../../comfy-workflows/${file}`, import.meta.url), "utf8"),
    ) as ComfyGraph;

  it("单参考：提示词 / 负向 / 参考图 / 尺寸 / 种子 / 输出节点都被探测到", () => {
    const graph = load("studio_image_compose1_qwen21.json");
    const probe = probeComfyWorkflow(graph);
    expect(probe.errors).toEqual([]);
    const m = probe.mapping;
    expect(m.kind).toBe("image");
    expect(m.supportedModes).toContain("reference");
    expect(m.promptPath).toBe("30.inputs.prompt");
    expect(m.negativePromptPath).toBe("30.inputs.negative_prompt");
    expect(m.imagePaths).toEqual(["20.inputs.image"]);
    expect(m.outputNodeId).toBe("10");
    expect(m.dimensionPaths).toEqual([{ width: "6.inputs.width", height: "6.inputs.height" }]);
    expect(m.seedPaths).toEqual(["8.inputs.seed"]);
  });

  it("双参考：两个 LoadImage 都是参考位", () => {
    const graph = load("studio_image_compose2_qwen21.json");
    const probe = probeComfyWorkflow(graph);
    expect(probe.errors).toEqual([]);
    const m = probe.mapping;
    expect(m.kind).toBe("image");
    expect(m.supportedModes).toContain("reference");
    expect(m.promptPath).toBe("30.inputs.prompt");
    expect(m.negativePromptPath).toBe("30.inputs.negative_prompt");
    expect(m.imagePaths).toEqual(["20.inputs.image", "23.inputs.image"]);
    expect(m.outputNodeId).toBe("10");
    expect(m.dimensionPaths).toEqual([{ width: "6.inputs.width", height: "6.inputs.height" }]);
    expect(m.seedPaths).toEqual(["8.inputs.seed"]);
  });

  it("applyWorkflowInputs 写入提示词、负向、参考图文件名、尺寸与种子，不残留 example.png", () => {
    const graph = load("studio_image_compose2_qwen21.json");
    const m = analyzeComfyWorkflow(graph);
    const out = applyWorkflowInputs(graph, m, {
      prompt: "Picture 1 is the hero. 出租车后座",
      negativePrompt: "blurry",
      imageNames: ["a.png", "b.png"],
      width: 576,
      height: 1024,
      seed: 77,
    });
    expect(out["30"]?.inputs.prompt).toBe("Picture 1 is the hero. 出租车后座");
    expect(out["30"]?.inputs.negative_prompt).toBe("blurry");
    expect(out["20"]?.inputs.image).toBe("a.png");
    expect(out["23"]?.inputs.image).toBe("b.png");
    expect(out["6"]?.inputs.width).toBe(576);
    expect(out["6"]?.inputs.height).toBe(1024);
    expect(out["8"]?.inputs.seed).toBe(77);
    expect(JSON.stringify(out)).not.toContain("example.png");
  });
});

describe("D-704 蒙版编辑槽位识别", () => {
  const editGraph = (channel: string, withMask = true, withSource = true): ComfyGraph => ({
    "10": {
      class_type: "LoadImage",
      inputs: { image: "src.png" },
      _meta: { title: withSource ? "Edit Source" : "加载图像" },
    },
    ...(withMask
      ? {
          "11": {
            class_type: "LoadImageMask",
            inputs: { image: "mask.png", channel },
            _meta: { title: "Edit Mask" },
          },
        }
      : {}),
    "20": {
      class_type: "CLIPTextEncode",
      inputs: { text: "p", clip: ["1", 0] },
      _meta: { title: "CLIP Text Encode (Positive Prompt)" },
    },
    "30": { class_type: "KSampler", inputs: { seed: 1 }, _meta: { title: "KSampler" } },
    "40": { class_type: "SaveImage", inputs: { images: ["30", 0] }, _meta: { title: "Save" } },
  });

  it("编辑原图标题 + 颜色通道蒙版加载节点产出两个必填编辑槽位", () => {
    const mapping = analyzeComfyWorkflow(editGraph("red"));
    expect(mapping.editSourcePath).toBe("10.inputs.image");
    expect(mapping.editMaskPath).toBe("11.inputs.image");
    const slots = inputContractFromComfy(mapping).slots;
    expect(slots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "edit_source", required: true, min: 1, max: 1 }),
        expect.objectContaining({ role: "edit_mask", required: true, min: 1, max: 1 }),
      ]),
    );
    // 编辑原图不再算作通用参考位。
    expect(mapping.imagePaths).toEqual([]);
  });

  it("透明度通道蒙版加载节点不识别（fail-closed）", () => {
    const mapping = analyzeComfyWorkflow(editGraph("alpha"));
    expect(mapping.editMaskPath).toBeUndefined();
    const roles = inputContractFromComfy(mapping).slots.map((s) => s.role);
    expect(roles).not.toContain("edit_source");
    expect(roles).not.toContain("edit_mask");
  });

  it("只有其一不产出", () => {
    for (const graph of [editGraph("red", false), editGraph("red", true, false)]) {
      const roles = inputContractFromComfy(analyzeComfyWorkflow(graph)).slots.map((s) => s.role);
      expect(roles).not.toContain("edit_source");
      expect(roles).not.toContain("edit_mask");
    }
  });
});
