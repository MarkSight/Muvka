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

/* ── contract fixtures mirroring real provider behaviours ──────────────── */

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

/* ── projection: role → field mapping & cardinality ───────────────────── */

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

/* ── the user-request ceiling: never up-fill, never over-use ──────────── */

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
      seedanceMultiImage, // capacity 4
    );
    expect(r.payload.images).toEqual(["a.png"]);
    // narrowing by USER request is "honored", not a lossy coercion
    expect(r.honored.join()).toMatch(/per user request/);
    expect(r.coercions).toEqual([]);
  });
});

/* ── coupled duration/resolution + aspect snapping ────────────────────── */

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
      wanReference, // 1080p allows [2,4,5,8,10]
    );
    expect(r.payload.resolution).toBe("1080p");
    expect(r.payload.duration).toBe(8); // 7 → nearest valid
    expect(r.coercions.join()).toMatch(/duration 7s not available/);
  });
});

/* ── three-tier usability ─────────────────────────────────────────────── */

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
          { role: "audio_follow", value: "snd.mp3" }, // no slot for it → dropped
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

/* ── ranking: style + quality decide between capable targets ──────────── */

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
      mk("anime", [{ domain: "2d_90s_japanese_anime", strength: 0.95 }]), // same family, fallback
      mk("flat", [{ domain: "2d_flat_design", strength: 0.7 }]), // exact, lower quality
    ]);
    // exact match outranks a higher-quality same-family fallback
    expect(ranking.best?.candidate.ref.providerId).toBe("flat");
  });
});

/* ── contracts derived from builtin ModelDefs reproduce worker payloads ── */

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
    expect(r.payload.images).toEqual(["first.png"]); // capability-correct: was 2, now 1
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

/* ── declarative output reading ───────────────────────────────────────── */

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
