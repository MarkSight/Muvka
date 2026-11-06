import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetVisualSpecSchema } from "@muvka/shared";
import { describe, expect, it, vi } from "vitest";
import {
  type ContinuityFrameObservation,
  type ContinuityQualitySubject,
  createContinuityVisionAnalyzer,
  evaluateContinuityQuality,
} from "./continuityQualityEvaluator";
import { VISION_IMAGE_MAX_BYTES } from "./visionAttachment";

function subject(kind: ContinuityQualitySubject["kind"]): ContinuityQualitySubject {
  if (kind === "character") {
    return {
      subjectId: "character_hero",
      kind,
      referenceHash: "hash-character",
      visualSpec: AssetVisualSpecSchema.parse({
        version: 1,
        kind,
        canonicalName: "Hero",
        immutableTraits: ["amber eyes"],
        signatureMarks: ["silver scar"],
      }),
      expectedState: { costume: "raincoat" },
    };
  }
  if (kind === "scene") {
    return {
      subjectId: "scene_station",
      kind,
      referenceHash: "hash-scene",
      visualSpec: AssetVisualSpecSchema.parse({
        version: 1,
        kind,
        canonicalName: "Station",
        topology: "one island platform",
        anchors: ["iron clock"],
      }),
      featureCard: {
        subjectType: "scene",
        silhouette: "long platform",
        palette: ["oxidized green"],
        costumeDetails: [],
        props: [],
        signatureMarks: ["iron clock"],
        negativeTraits: [],
        recommendedShotSizes: ["wide"],
        lightingNotes: "overcast",
        source: "vision",
        confidence: "high",
        modelId: "vision-model",
        imageSha256: "hash-scene",
        promptVersion: "feature-card-v1",
      },
    };
  }
  return {
    subjectId: "prop_key",
    kind,
    referenceHash: "hash-prop",
    visualSpec: AssetVisualSpecSchema.parse({
      version: 1,
      kind,
      canonicalName: "Key",
      geometry: "long bow and three teeth",
      scale: "palm-sized",
      ownerCharacterIds: ["character_hero"],
    }),
  };
}

function observation(
  value: ContinuityQualitySubject,
  facetStatus: "match" | "mismatch" | "unavailable" = "match",
): ContinuityFrameObservation {
  const facets =
    value.kind === "character"
      ? { immutableTraits: facetStatus, signatureMarks: facetStatus }
      : value.kind === "scene"
        ? { topology: facetStatus, anchors: facetStatus, palette: facetStatus }
        : { geometry: facetStatus, scale: facetStatus, ownership: facetStatus };
  return {
    subjectId: value.subjectId,
    visible: true,
    facets,
    state: value.kind === "character" ? { costume: "raincoat" } : {},
    confidence: "high",
  };
}

const base = {
  candidateId: "candidate_1",
  candidateHash: "candidate-hash",
  mediaKind: "image" as const,
  mediaPath: "C:\\private\\candidate.png?token=secret",
  visionModelId: "vision-model",
};

describe.each(["character", "scene", "prop"] as const)("%s continuity evidence", (kind) => {
  it("passes matching required facts", async () => {
    const required = subject(kind);
    const result = await evaluateContinuityQuality(
      { ...base, subjects: [required] },
      { analyzeFrame: async () => [observation(required)] },
    );

    expect(result.status).toBe("pass");
    expect(result.checks.every((check) => check.status === "pass")).toBe(true);
    expect(result.calls).toEqual({ ffmpeg: 0, vision: 1 });
  });

  it("fails a visible mismatch", async () => {
    const required = subject(kind);
    const result = await evaluateContinuityQuality(
      { ...base, subjects: [required] },
      { analyzeFrame: async () => [observation(required, "mismatch")] },
    );

    expect(result.status).toBe("fail");
    expect(result.checks).toContainEqual(
      expect.objectContaining({ status: "fail", detailCode: "visual_fact_mismatch" }),
    );
  });
});

describe("bounded video continuity evidence", () => {
  it("samples exactly first/middle/last and fails an unapproved cross-frame state change", async () => {
    const required = subject("character");
    const analyze = vi.fn(async ({ timestampMs }: { timestampMs: number | null }) => [
      {
        ...observation(required),
        state: { costume: timestampMs === 4_000 ? "red coat" : "raincoat" },
      },
    ]);
    const result = await evaluateContinuityQuality(
      {
        ...base,
        mediaKind: "video",
        mediaPath: "C:\\private\\clip.mp4?token=secret",
        durationSec: 8,
        subjects: [required],
      },
      {
        extractVideoFrames: async () => [
          { imagePath: "frame-0.png", timestampMs: 0 },
          { imagePath: "frame-1.png", timestampMs: 4_000 },
          { imagePath: "frame-2.png", timestampMs: 7_950 },
        ],
        analyzeFrame: analyze,
      },
    );

    expect(result.status).toBe("fail");
    expect(result.frameTimestampsMs).toEqual([0, 4_000, 7_950]);
    expect(result.calls).toEqual({ ffmpeg: 3, vision: 3 });
    expect(analyze).toHaveBeenCalledTimes(3);
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        facet: "cross_frame:costume",
        detailCode: "unapproved_cross_frame_state_change",
      }),
    );
  });

  it("warns instead of passing when a required subject is partially invisible", async () => {
    const required = subject("prop");
    let call = 0;
    const result = await evaluateContinuityQuality(
      {
        ...base,
        mediaKind: "video",
        mediaPath: "clip.mp4",
        durationSec: 6,
        subjects: [required],
      },
      {
        extractVideoFrames: async () => [
          { imagePath: "first.png", timestampMs: 0 },
          { imagePath: "middle.png", timestampMs: 3_000 },
          { imagePath: "last.png", timestampMs: 5_950 },
        ],
        analyzeFrame: async () => {
          call += 1;
          return call === 2
            ? [{ ...observation(required), visible: false, facets: {} }]
            : [observation(required)];
        },
      },
    );

    expect(result.status).toBe("warn");
    expect(result.checks).toContainEqual(
      expect.objectContaining({ status: "warn", detailCode: "subject_not_visible" }),
    );
  });

  it("returns unavailable on ffmpeg failure without calling vision", async () => {
    const analyze = vi.fn();
    const result = await evaluateContinuityQuality(
      {
        ...base,
        mediaKind: "video",
        mediaPath: "clip.mp4",
        durationSec: 6,
        subjects: [subject("scene")],
      },
      {
        runCommand: async () => {
          throw new Error("ffmpeg path C:\\secret\\clip.mp4 failed");
        },
        analyzeFrame: analyze,
      },
    );

    expect(result).toMatchObject({
      status: "unavailable",
      reasonCode: "frame_extraction_unavailable",
      calls: { ffmpeg: 1, vision: 0 },
    });
    expect(analyze).not.toHaveBeenCalled();
  });
});

describe("unavailable and redacted evidence", () => {
  it("never turns a vision error into pass and does not expose paths, tokens, or raw state", async () => {
    const required = subject("character");
    const result = await evaluateContinuityQuality(
      { ...base, subjects: [required] },
      {
        analyzeFrame: async () => {
          throw new Error("provider leaked token=secret at C:\\private\\candidate.png");
        },
      },
    );

    expect(result).toMatchObject({
      status: "unavailable",
      reasonCode: "vision_model_unavailable",
      calls: { ffmpeg: 0, vision: 1 },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("token=secret");
    expect(serialized).not.toContain("C:\\\\private");
  });

  it("returns unavailable when no required subject or analyzer exists", async () => {
    await expect(evaluateContinuityQuality({ ...base, subjects: [] })).resolves.toMatchObject({
      status: "unavailable",
      reasonCode: "required_subjects_missing",
    });
    await expect(
      evaluateContinuityQuality({ ...base, subjects: [subject("prop")] }),
    ).resolves.toMatchObject({
      status: "unavailable",
      reasonCode: "vision_model_unavailable",
    });
  });
});

describe("vision attachment budget", () => {
  it("超预算帧按 vision_model_unavailable 收口，不整文件读入也不调用模型", async () => {
    const dir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "continuity-budget-"));
    try {
      const imagePath = join(dir, "huge.png");
      writeFileSync(imagePath, "");
      truncateSync(imagePath, VISION_IMAGE_MAX_BYTES + 1);
      const call = vi.fn();
      const result = await evaluateContinuityQuality(
        { ...base, mediaPath: imagePath, subjects: [subject("character")] },
        { analyzeFrame: createContinuityVisionAnalyzer({ model: "vision-model", call }) },
      );
      expect(result).toMatchObject({
        status: "unavailable",
        reasonCode: "vision_model_unavailable",
      });
      expect(call).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
