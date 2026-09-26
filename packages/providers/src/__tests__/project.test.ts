/**
 * 意图 → provider payload 投影、适配度评估与候选排序的守护（`project`、`evaluateFit`、
 * `rankCandidates`、`readResult`）。
 *
 * 守护的契约：角色到字段的映射与数量上限按契约裁剪；用户请求是上限，按用户收窄记为
 * honored、不记 lossy coercion；不支持的值吸附到最近的合法值（画幅取最接近的那个，而不是
 * 列表第一个）；适配度分 cannot / can / preferred 三档——必需槽缺失、请求语音但模型没音频、
 * 跨风格族一律 cannot，丢掉用户素材只能算 can；排序先看风格族再看质量先验；`readResult`
 * 对未知状态按 running 处理，不猜终态。
 * fixture 的契约对象按真实 provider 行为手写，`a.png`、`realpeople_modern_city` 等是固定值。
 */
import {
  type GenerationCandidate,
  GenerationCandidateSchema,
  type GenerationIntent,
  GenerationIntentSchema,
  type InputContract,
  InputContractSchema,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { inputContractFromModel } from "../contractFromModel.js";
import { evaluateFit, rankCandidates } from "../fit.js";
import { project, readResult } from "../project.js";

// ── 契约 fixture：照真实 provider 行为手写 ───────────────────────────────────────────

const seedanceMultiImage: InputContract = InputContractSchema.parse({
  kind: "video",
  slots: [
    { role: "identity_ref", required: true, min: 1, max: 4, field: "images", as: "url_array" },
  ],
  durationResolution: [{ duration: [4, 5, 6, 8, 10], resolution: ["480p", "720p", "1080p"] }],
  audio: "optional",
  scalarFields: { aspect: "ratio" },
});

const wanReference: InputContract = InputContractSchema.parse({
  kind: "video",
  slots: [
    { role: "identity_ref", required: true, min: 1, max: 1, field: "images", as: "url_array" },
  ],
  durationResolution: [{ duration: [2, 4, 5, 8, 10], resolution: ["720p", "1080p"] }],
  audio: "optional",
  scalarFields: { aspect: "ratio" },
});

const firstFrameVideo: InputContract = InputContractSchema.parse({
  kind: "video",
  promptFormat: "first_frame",
  slots: [{ role: "first_frame", required: true, min: 1, max: 1, field: "image", as: "url" }],
  audio: false,
});

function intent(over: Partial<GenerationIntent> = {}): GenerationIntent {
  return GenerationIntentSchema.parse({ modality: "video", content: { text: "a shot" }, ...over });
}

// ── 投影：角色 → 字段映射与数量上限 ──────────────────────────────────────────────────────

describe("project — payload shaping (parity with reference impl)", () => {
  it("multi-image: maps identity refs to images[], honours audio opt-in", () => {
    const r = project(
      intent({
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "identity_ref", value: "b.png" },
        ],
        durationSec: 5,
        resolution: "720p",
        request: { maxByRole: {}, wantsVoice: true, wantsNativeAudio: false },
      }),
      seedanceMultiImage,
    );
    expect(r.payload.images).toEqual(["a.png", "b.png"]);
    expect(r.payload.duration).toBe(5);
    expect(r.payload.resolution).toBe("720p");
    expect(r.payload.generate_audio).toBe(true);
    expect(r.feasible).toBe(true);
    expect(r.coercions).toEqual([]);
  });

  it("single-ref model: caps N refs to 1 and records it as a LOSSY api coercion", () => {
    const r = project(
      intent({
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "identity_ref", value: "b.png" },
          { role: "identity_ref", value: "c.png" },
        ],
      }),
      wanReference,
    );
    expect(r.payload.images).toEqual(["a.png"]);
    expect(r.coercions.join()).toMatch(/api accepts 1, dropped 2/);
    expect(r.honored).toEqual([]);
  });
});

// ── 用户请求是上限：不补足、不超额 ────────────────────────────────────────────────────────

describe("project — user request is a ceiling", () => {
  it("uses ONE image when the user asked for one, even though the api takes four", () => {
    const r = project(
      intent({
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "identity_ref", value: "b.png" },
          { role: "identity_ref", value: "c.png" },
        ],
        request: { maxByRole: { identity_ref: 1 }, wantsVoice: false, wantsNativeAudio: false },
      }),
      seedanceMultiImage, // 该契约最多收 4 张
    );
    expect(r.payload.images).toEqual(["a.png"]);
    // 按用户请求收窄记为 honored，不算有损 coercion
    expect(r.honored.join()).toMatch(/per user request/);
    expect(r.coercions).toEqual([]);
  });
});

// ── 时长与分辨率联动，以及画幅吸附 ────────────────────────────────────────────────────────

describe("project — aspect snapping", () => {
  const imageWithAspects: InputContract = InputContractSchema.parse({
    kind: "image",
    aspectRatios: ["1:1", "9:16", "16:9", "3:4", "4:3"],
    scalarFields: { aspect: "ratio" },
  });

  it("snaps an unsupported wide ratio to the closest (widest) allowed, not the first", () => {
    const r = project(intent({ modality: "image", aspect: "4:1" }), imageWithAspects);
    expect(r.payload.ratio).toBe("16:9");
    expect(r.coercions.join()).toMatch(/aspect 4:1 not supported, using 16:9/);
  });

  it("passes a supported ratio through unchanged", () => {
    const r = project(intent({ modality: "image", aspect: "9:16" }), imageWithAspects);
    expect(r.payload.ratio).toBe("9:16");
  });
});

describe("project — value snapping", () => {
  it("snaps duration to the nearest valid value for the chosen resolution", () => {
    const r = project(
      intent({
        material: [{ role: "identity_ref", value: "a.png" }],
        durationSec: 7,
        resolution: "1080p",
      }),
      wanReference, // 1080p 允许的时长集是 [2,4,5,8,10]
    );
    expect(r.payload.resolution).toBe("1080p");
    expect(r.payload.duration).toBe(8); // 7 吸附到最近的合法值 8
    expect(r.coercions.join()).toMatch(/duration 7s not available/);
  });
});

// ── 三档可用性：cannot / can / preferred ─────────────────────────────────────────

describe("evaluateFit — cannot / can / preferred", () => {
  const candidate = (over: Partial<GenerationCandidate>): GenerationCandidate =>
    GenerationCandidateSchema.parse({
      ref: { providerId: "p" },
      kind: "video",
      input: seedanceMultiImage,
      ...over,
    });

  it("CANNOT: required input missing", () => {
    const f = evaluateFit(intent({ material: [] }), candidate({ input: firstFrameVideo }));
    expect(f.tier).toBe("cannot");
  });

  it("CANNOT: voice requested but model has no audio", () => {
    const f = evaluateFit(
      intent({
        material: [{ role: "first_frame", value: "k.png" }],
        request: { maxByRole: {}, wantsVoice: true, wantsNativeAudio: false },
      }),
      candidate({ input: firstFrameVideo }),
    );
    expect(f.tier).toBe("cannot");
  });

  it("CAN (not preferred): works but drops user material", () => {
    const f = evaluateFit(
      intent({
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "audio_follow", value: "snd.mp3" }, // 没有对应槽位，会被丢掉
        ],
      }),
      candidate({}),
    );
    expect(f.tier).toBe("can");
    expect(f.projection.dropped).toContain("audio_follow");
  });

  it("PREFERRED: clean fit + exact style match", () => {
    const f = evaluateFit(
      intent({
        material: [{ role: "identity_ref", value: "a.png" }],
        styleTarget: { domain: "realpeople_modern_city", descriptors: [] },
      }),
      candidate({ styles: [{ domain: "realpeople_modern_city", strength: 0.9 }] }),
    );
    expect(f.tier).toBe("preferred");
  });

  it("CAN: same-family style (another 2d_* graph) is usable but not preferred", () => {
    const f = evaluateFit(
      intent({
        material: [{ role: "identity_ref", value: "a.png" }],
        styleTarget: { domain: "2d_flat_design", descriptors: [] },
      }),
      candidate({ styles: [{ domain: "2d_90s_japanese_anime", strength: 0.9 }] }),
    );
    expect(f.tier).toBe("can");
  });

  it("CANNOT: cross-family style (real-people graph for a 2D project) is gated", () => {
    const f = evaluateFit(
      intent({
        material: [{ role: "identity_ref", value: "a.png" }],
        styleTarget: { domain: "2d_flat_design", descriptors: [] },
      }),
      candidate({ styles: [{ domain: "realpeople_modern_city", strength: 0.95 }] }),
    );
    expect(f.tier).toBe("cannot");
  });
});

// ── 排序：在都能用的目标之间由风格与质量决定 ───────────────────────────────────────────────────

describe("rankCandidates — multi-scenario style & quality", () => {
  const mk = (id: string, styles: { domain: string; strength: number }[]): GenerationCandidate =>
    GenerationCandidateSchema.parse({
      ref: { providerId: id },
      kind: "video",
      input: seedanceMultiImage,
      styles,
    });

  it("for a real-people project: higher quality prior wins; 2D + 3D graphs excluded", () => {
    const real = intent({
      material: [{ role: "identity_ref", value: "a.png" }],
      styleTarget: { domain: "realpeople_modern_city", descriptors: [] },
    });
    const ranking = rankCandidates(real, [
      mk("anime2d", [{ domain: "2d_90s_japanese_anime", strength: 0.95 }]),
      mk("render3d", [{ domain: "3d_anime_render", strength: 0.9 }]),
      mk("realLow", [{ domain: "realpeople_modern_city", strength: 0.8 }]),
      mk("realHigh", [{ domain: "realpeople_modern_city", strength: 0.95 }]),
    ]);
    expect(ranking.best?.candidate.ref.providerId).toBe("realHigh");
    expect(ranking.usable.map((f) => f.candidate.ref.providerId)).toEqual(["realHigh", "realLow"]);
    expect(ranking.rejected.map((f) => f.candidate.ref.providerId).sort()).toEqual([
      "anime2d",
      "render3d",
    ]);
  });

  it("prefers an exact in-family match over a mere same-family fallback", () => {
    const flat2d = intent({
      material: [{ role: "identity_ref", value: "a.png" }],
      styleTarget: { domain: "2d_flat_design", descriptors: [] },
    });
    const ranking = rankCandidates(flat2d, [
      mk("anime", [{ domain: "2d_90s_japanese_anime", strength: 0.95 }]), // 同族回退项
      mk("flat", [{ domain: "2d_flat_design", strength: 0.7 }]), // 精确匹配，但质量分更低
    ]);
    // 精确匹配胜过质量更高但只是同族的回退项
    expect(ranking.best?.candidate.ref.providerId).toBe("flat");
  });
});

// ── 由内置 ModelDef 推出的契约要复现 worker 的 payload ─────────────────────────────────

describe("inputContractFromModel — parity with worker payloads", () => {
  it("image model: maps refs to images[], keeps prompt (old image payload shape)", () => {
    const img = BUILTIN_PROVIDERS.find((p) => p.id === "generic-image")!.models[0]!;
    const r = project(
      intent({
        modality: "image",
        content: { text: "a hero portrait" },
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "identity_ref", value: "b.png" },
        ],
      }),
      inputContractFromModel(img),
    );
    expect(r.payload).toMatchObject({ prompt: "a hero portrait", images: ["a.png", "b.png"] });
  });

  it("first-frame video model (maxReferenceImages 1) caps two frames to one", () => {
    const ff = BUILTIN_PROVIDERS.find((p) => p.id === "generic-video")!.models.find(
      (m) => m.kind === "video" && m.modelName === "first-frame-default",
    )!;
    const r = project(
      intent({
        material: [
          { role: "identity_ref", value: "first.png" },
          { role: "identity_ref", value: "last.png" },
        ],
        durationSec: 5,
      }),
      inputContractFromModel(ff),
    );
    expect(r.payload.images).toEqual(["first.png"]); // 按能力裁剪：原来给 2 张，现在只留 1 张
    expect(r.payload.duration).toBe(5);
  });

  it("seedance video model (maxReferenceImages 4) keeps multiple refs", () => {
    const sd = BUILTIN_PROVIDERS.find((p) => p.id === "generic-video")!.models.find(
      (m) => m.kind === "video" && m.modelName === "seedance-2-0",
    )!;
    const r = project(
      intent({
        material: [
          { role: "identity_ref", value: "a.png" },
          { role: "identity_ref", value: "b.png" },
          { role: "identity_ref", value: "c.png" },
        ],
      }),
      inputContractFromModel(sd),
    );
    expect(r.payload.images).toEqual(["a.png", "b.png", "c.png"]);
  });

  it("tts model maps words and voice id to the api fields", () => {
    const tts = BUILTIN_PROVIDERS.find((p) => p.id === "generic-tts")!.models[0]!;
    const r = project(
      GenerationIntentSchema.parse({
        modality: "tts",
        material: [
          { role: "voice_text", value: "hello there" },
          { role: "voice_id", value: "f_warm_1" },
        ],
      }),
      inputContractFromModel(tts),
    );
    expect(r.payload).toMatchObject({ input: "hello there", voice: "f_warm_1" });
    expect(r.feasible).toBe(true);
  });
});

// ── 声明式读取输出 ────────────────────────────────────────────────────────────────

describe("readResult — tolerant, contract-driven", () => {
  const oc = {
    taskIdPaths: ["data.id"],
    statusPaths: ["data.status"],
    doneValues: ["succeeded"],
    failValues: ["failed"],
    resultPaths: ["data.output.url"],
    errorPaths: ["data.error.message"],
  };
  it("reads a nested success url", () => {
    expect(readResult({ data: { status: "succeeded", output: { url: "v.mp4" } } }, oc)).toEqual({
      state: "succeeded",
      resultUrl: "v.mp4",
    });
  });
  it("reads a failure message", () => {
    expect(readResult({ data: { status: "failed", error: { message: "nope" } } }, oc)).toEqual({
      state: "failed",
      error: "nope",
    });
  });
  it("treats unknown status as running", () => {
    expect(readResult({ data: { status: "queued" } }, oc)).toEqual({ state: "running" });
  });
});
