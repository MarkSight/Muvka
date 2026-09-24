import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type MaterialManifest,
  type MaterialRef,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type ContinuityCarrierPlan,
  type ContinuityCarrierPlanFailure,
  type ContinuityCarrierPlanResult,
  type ContinuityKeyframeCandidate,
  planContinuityCarriers,
} from "../continuityCarrierPlanner.js";

// ---------------------------------------------------------------------------
// Fixtures — profiles mirror the real declarations (H3 cloud/ref2va, Seedance
// style multi-reference, Vidu/Wan frame-only) without naming a vendor in the
// planner itself.
// ---------------------------------------------------------------------------

const BASE_CONSTRAINTS = {
  minDurationMs: 4000,
  maxDurationMs: 15000,
  maxImages: 9,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 9,
  audio: "optional" as const,
  resolutions: ["768P", "2K"],
  aspectRatios: ["16:9", "9:16"],
};

/** H3-like: reference and first/last frames are mutually exclusive. */
function profile(
  overrides: Record<string, unknown> = {},
  constraintOverrides: Record<string, unknown> = {},
): CapabilityProfile {
  return CapabilityProfileSchema.parse({
    profileId: "minimax_h3_v2:MiniMax-H3",
    profileVersion: 1,
    provider: "minimax",
    service: "minimax_h3_v2",
    modelId: "MiniMax-H3",
    modes: ["text", "first", "last", "first_last", "reference"],
    promptStage: "creative_instruction",
    constraints: { ...BASE_CONSTRAINTS, ...constraintOverrides },
    exclusiveModePairs: [
      ["first_last", "reference"],
      ["first", "reference"],
      ["last", "reference"],
    ],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    ...overrides,
  });
}

/** Vidu/Wan-like: no reference carrier at all, frames only. */
function frameOnlyProfile(constraintOverrides: Record<string, unknown> = {}): CapabilityProfile {
  return profile(
    {
      profileId: "minimax_video_v1:MiniMax-Hailuo-2.3",
      service: "minimax_video_v1",
      modelId: "MiniMax-Hailuo-2.3",
      modes: ["text", "first", "last", "first_last"],
      exclusiveModePairs: [],
    },
    constraintOverrides,
  );
}

/** Seedance-like: a multi-reference profile without exclusive mode pairs. */
function multiReferenceProfile(
  constraintOverrides: Record<string, unknown> = {},
): CapabilityProfile {
  return profile(
    {
      profileId: "volcengine_ark:doubao-seedance-2-5-260628",
      service: "volcengine_ark",
      modelId: "doubao-seedance-2-5-260628",
      exclusiveModePairs: [],
    },
    constraintOverrides,
  );
}

function material(input: {
  materialId: string;
  order: number;
  modality?: MaterialRef["modality"];
  semanticRole?: MaterialRef["semanticRole"];
  subjectIds?: string[];
  required?: boolean;
  /** `null` deliberately leaves the material without a content hash. */
  contentHash?: string | null;
}): MaterialRef {
  const ref: MaterialRef = {
    materialId: input.materialId,
    modality: input.modality ?? "image",
    semanticRole: input.semanticRole ?? "identity",
    subjectIds: input.subjectIds ?? ["char-lin"],
    required: input.required ?? false,
    order: input.order,
  };
  const hash = input.contentHash === undefined ? `sha-${input.materialId}` : input.contentHash;
  if (hash !== null) ref.contentHash = hash;
  return ref;
}

function identity(materialId: string, order: number, subjectId: string, required = true) {
  return material({
    materialId,
    order,
    semanticRole: "identity",
    subjectIds: [subjectId],
    required,
  });
}

function scene(materialId: string, order: number, subjectId: string, required = true) {
  return material({ materialId, order, semanticRole: "scene", subjectIds: [subjectId], required });
}

/**
 * Third semantic reference kind. The `prop` role (D-008) rides exactly the same
 * path, but it only exists once `packages/shared` is rebuilt — the published
 * `dist` this suite resolves against still lacks it, so fixtures stay inside the
 * roles both builds declare.
 */
function style(materialId: string, order: number, subjectId: string, required = false) {
  return material({ materialId, order, semanticRole: "style", subjectIds: [subjectId], required });
}

function firstFrame(materialId: string, order: number, subjectIds: string[], required = true) {
  return material({
    materialId,
    order,
    semanticRole: "first_frame",
    subjectIds,
    required,
  });
}

function lastFrame(materialId: string, order: number, subjectIds: string[] = [], required = true) {
  return material({ materialId, order, semanticRole: "last_frame", subjectIds, required });
}

function dialogue(materialId: string, order: number, required = false) {
  return material({
    materialId,
    order,
    modality: "text",
    semanticRole: "voice",
    subjectIds: [],
    required,
  });
}

function manifest(materials: MaterialRef[]): MaterialManifest {
  return { manifestId: "manifest-1", planId: "plan-1", planRevision: 3, materials };
}

function keyframe(
  overrides: Partial<ContinuityKeyframeCandidate> = {},
): ContinuityKeyframeCandidate {
  return {
    storyboardId: "sb-shot-1",
    contentHash: "sha-keyframe-1",
    subjectIds: ["char-lin"],
    gatePassed: true,
    ...overrides,
  };
}

function planned(result: ContinuityCarrierPlanResult): ContinuityCarrierPlan {
  if (!result.ok) throw new Error(`expected a plan, got ${result.code}: ${result.message}`);
  return result.value;
}

function failed(result: ContinuityCarrierPlanResult): ContinuityCarrierPlanFailure {
  if (result.ok) throw new Error(`expected a failure, got mode ${result.value.mode}`);
  return result;
}

// ---------------------------------------------------------------------------
// Decision table
// ---------------------------------------------------------------------------

describe("continuity carrier planner (D-009)", () => {
  describe("reference carrier", () => {
    it("carries every required semantic reference in manifest order", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 3, "char-lin"),
          scene("mat-rooftop", 1, "scene-rooftop"),
        ]),
        profile: profile(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.keyframeCarrierUsed).toBe(false);
      expect(plan.keyframeCarrier).toBeNull();
      expect(plan.selectedMaterialIds).toEqual(["mat-rooftop", "mat-lin"]);
      expect(Object.keys(plan.coverage)).toEqual(["char-lin", "scene-rooftop"]);
      expect(plan.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "material",
        materialId: "mat-lin",
      });
      expect(plan.coverage["scene-rooftop"]).toEqual({
        subjectId: "scene-rooftop",
        kind: "material",
        materialId: "mat-rooftop",
      });
      expect(plan.optionalReductions).toEqual([]);
      expect(plan.dischargedByKeyframe).toEqual([]);
      expect(plan.preservedConstraints.length).toBeGreaterThan(0);
    });

    it("prefers the reference carrier over an available validated keyframe", () => {
      const result = planContinuityCarriers({
        manifest: manifest([identity("mat-lin", 1, "char-lin")]),
        profile: profile(),
        keyframe: keyframe(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.keyframeCarrierUsed).toBe(false);
      expect(plan.keyframeCarrier).toBeNull();
      expect(plan.selectedMaterialIds).toEqual(["mat-lin"]);
    });

    it("reduces optional references over capacity but never required ones", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 2, "char-lin"),
          scene("mat-rooftop", 1, "scene-rooftop"),
          style("mat-noir", 3, "style-noir"),
        ]),
        profile: profile({}, { maxImages: 2, maxTotalReferences: 2 }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.selectedMaterialIds).toEqual(["mat-rooftop", "mat-lin"]);
      expect(plan.coverage["style-noir"]).toBeUndefined();
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-noir",
          reason: "over_capacity",
          message: "optional image reference exceeds profile capacity",
        },
      ]);
    });

    it("admits optional references in (order, materialId) sequence and reports missing hashes", () => {
      // Array order is deliberately reversed: it must not influence the plan.
      const result = planContinuityCarriers({
        manifest: manifest([
          style("mat-late", 2, "style-b"),
          material({
            materialId: "mat-nohash",
            order: 3,
            semanticRole: "style",
            required: false,
            contentHash: null,
          }),
          style("mat-early", 1, "style-a"),
        ]),
        profile: profile({}, { maxImages: 1, maxTotalReferences: 1 }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.selectedMaterialIds).toEqual(["mat-early"]);
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-late",
          reason: "over_capacity",
          message: "optional image reference exceeds profile capacity",
        },
        {
          materialId: "mat-nohash",
          reason: "missing_content_hash",
          message: "optional material has no content hash and cannot be sent",
        },
      ]);
    });

    it("rejects an optional first/last frame mixed into a reference plan", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          lastFrame("mat-prev-last", 2, [], false),
        ]),
        profile: multiReferenceProfile(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.selectedMaterialIds).toEqual(["mat-lin"]);
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-prev-last",
          reason: "not_carried_by_reference_mode",
          message: "reference mode must not mix first/last frames into reference materials",
        },
      ]);
    });
  });

  describe("frame carrier", () => {
    it("uses a gate-passed keyframe that covers every required subject", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          scene("mat-rooftop", 1, "scene-rooftop"),
          identity("mat-lin", 2, "char-lin"),
          dialogue("txt-line-1", 9),
        ]),
        profile: frameOnlyProfile({ maxImages: 2, maxTotalReferences: 2 }),
        keyframe: keyframe({ subjectIds: ["char-lin", "scene-rooftop"] }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("first");
      expect(plan.keyframeCarrierUsed).toBe(true);
      expect(plan.keyframeCarrier).toEqual({
        storyboardId: "sb-shot-1",
        role: "first_frame",
        contentHash: "sha-keyframe-1",
        subjectIds: ["char-lin", "scene-rooftop"],
      });
      expect(plan.selectedMaterialIds).toEqual(["txt-line-1"]);
      expect(plan.dischargedByKeyframe).toEqual(["mat-rooftop", "mat-lin"]);
      expect(Object.keys(plan.coverage)).toEqual(["char-lin", "scene-rooftop"]);
      expect(plan.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "keyframe",
        keyframeId: "sb-shot-1",
      });
      expect(plan.optionalReductions).toEqual([]);
    });

    it("carries a required last frame as first_last", () => {
      const result = planContinuityCarriers({
        manifest: manifest([identity("mat-lin", 1, "char-lin"), lastFrame("mat-prev-last", 2)]),
        profile: frameOnlyProfile(),
        keyframe: keyframe(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("first_last");
      expect(plan.keyframeCarrierUsed).toBe(true);
      expect(plan.keyframeCarrier?.role).toBe("first_frame");
      expect(plan.selectedMaterialIds).toEqual(["mat-prev-last"]);
      expect(plan.dischargedByKeyframe).toEqual(["mat-lin"]);
      expect(plan.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "keyframe",
        keyframeId: "sb-shot-1",
      });
    });

    it("binds the keyframe to the manifest first_frame material with the same body", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          firstFrame("mat-kf", 1, ["char-lin"]),
          identity("mat-lin", 2, "char-lin"),
        ]),
        profile: frameOnlyProfile({ maxImages: 1, maxTotalReferences: 1 }),
        keyframe: keyframe({ contentHash: "sha-mat-kf" }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("first");
      expect(plan.selectedMaterialIds).toEqual(["mat-kf"]);
      expect(plan.keyframeCarrier?.materialId).toBe("mat-kf");
      expect(plan.dischargedByKeyframe).toEqual(["mat-lin"]);
      expect(plan.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "keyframe",
        keyframeId: "sb-shot-1",
        materialId: "mat-kf",
      });
    });

    it("reduces optional media instead of mixing it into a frame request", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          style("mat-noir", 2, "style-noir"),
        ]),
        profile: frameOnlyProfile(),
        keyframe: keyframe(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("first");
      expect(plan.selectedMaterialIds).toEqual([]);
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-noir",
          reason: "not_carried_by_frame_mode",
          message:
            "first mode carries only the frame carrier; the validated keyframe covers the required subjects",
        },
      ]);
    });
  });

  describe("frame coverage falls back or fails", () => {
    it("falls back to the reference carrier when the keyframe covers only some subjects", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          scene("mat-rooftop", 2, "scene-rooftop"),
        ]),
        profile: profile(),
        keyframe: keyframe({ subjectIds: ["char-lin"] }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("reference");
      expect(plan.keyframeCarrierUsed).toBe(false);
      expect(plan.selectedMaterialIds).toEqual(["mat-lin", "mat-rooftop"]);
      expect(plan.optionalReductions).toEqual([]);
    });

    it("fails with reference_capacity_insufficient when neither carrier covers the closure", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          scene("mat-rooftop", 2, "scene-rooftop"),
        ]),
        profile: frameOnlyProfile(),
        keyframe: keyframe({ subjectIds: ["char-lin"] }),
      });
      const failure = failed(result);
      expect(failure.code).toBe("reference_capacity_insufficient");
      expect(failure.productionCode).toBe("reference_unavailable");
      expect(failure.recoverable).toBe(false);
      expect(failure.details.referenceRejection).toBe("reference_mode_not_declared");
      expect(failure.details.frameRejection).toBe("keyframe_does_not_cover_required_subjects");
      expect(failure.details.requiredSubjects).toEqual(["char-lin", "scene-rooftop"]);
    });
  });

  describe("first/reference exclusivity", () => {
    it("never mixes a required first frame with generic reference materials", () => {
      const exclusive = profile();
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          lastFrame("mat-prev-last", 2),
          style("mat-noir", 3, "style-noir"),
        ]),
        profile: exclusive,
        keyframe: keyframe(),
      });
      const plan = planned(result);
      expect(exclusive.modes).toContain(plan.mode);
      expect(plan.mode).toBe("first_last");
      // The identity reference is discharged by the keyframe, never sent
      // alongside the frame carrier the profile declares exclusive.
      expect(plan.selectedMaterialIds).toEqual(["mat-prev-last"]);
      expect(plan.dischargedByKeyframe).toEqual(["mat-lin"]);
      expect(plan.keyframeCarrierUsed).toBe(true);
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-noir",
          reason: "not_carried_by_frame_mode",
          message:
            "first_last mode carries only the frame carrier; the validated keyframe covers the required subjects",
        },
      ]);
    });

    it("returns the declared H3 deployment binding ids (ref2va / fl2va)", () => {
      const reference = planned(
        planContinuityCarriers({
          manifest: manifest([identity("mat-lin", 1, "char-lin")]),
          profile: profile({
            modes: ["ref2va"],
            exclusiveModePairs: [],
            promptStage: "h3_rewrite",
          }),
        }),
      );
      expect(reference.mode).toBe("ref2va");
      expect(reference.selectedMaterialIds).toEqual(["mat-lin"]);

      const frame = planned(
        planContinuityCarriers({
          manifest: manifest([identity("mat-lin", 1, "char-lin")]),
          profile: profile({
            modes: ["fl2va"],
            exclusiveModePairs: [],
            promptStage: "h3_rewrite",
          }),
          keyframe: keyframe(),
        }),
      );
      expect(frame.mode).toBe("fl2va");
      expect(frame.keyframeCarrierUsed).toBe(true);
      expect(frame.dischargedByKeyframe).toEqual(["mat-lin"]);
    });
  });

  describe("required capacity", () => {
    it("uses the frame carrier when the required closure exceeds reference capacity", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          scene("mat-rooftop", 2, "scene-rooftop"),
        ]),
        profile: frameOnlyProfile({ maxImages: 2, maxTotalReferences: 2 }),
        keyframe: keyframe({ subjectIds: ["char-lin", "scene-rooftop"] }),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("first");
      expect(plan.dischargedByKeyframe).toEqual(["mat-lin", "mat-rooftop"]);
    });

    it("fails with reference_capacity_insufficient for an oversized required closure", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          identity("mat-lin", 1, "char-lin"),
          identity("mat-yan", 2, "char-yan"),
        ]),
        profile: profile({}, { maxImages: 1, maxTotalReferences: 1 }),
        keyframe: keyframe({ gatePassed: false }),
      });
      const failure = failed(result);
      expect(failure.code).toBe("reference_capacity_insufficient");
      expect(failure.details.referenceRejection).toBe("required_reference_exceeds_capacity");
      expect(failure.details.frameRejection).toBe("no_gate_passed_keyframe");
      expect(failure.details.requiredMaterialIds).toEqual(["mat-lin", "mat-yan"]);
      expect(failure.details.gatePassedKeyframeOffered).toBe(false);
    });

    it("never downgrades a shot with required visual subjects to text", () => {
      const result = planContinuityCarriers({
        manifest: manifest([identity("mat-lin", 1, "char-lin"), dialogue("txt-line-1", 2)]),
        profile: frameOnlyProfile(),
      });
      const failure = failed(result);
      expect(failure.code).toBe("reference_capacity_insufficient");
      expect(failure.details.referenceRejection).toBe("reference_mode_not_declared");
      expect(failure.details.frameRejection).toBe("no_gate_passed_keyframe");
    });
  });

  describe("text carrier", () => {
    it("plans text for a shot with no required media and reduces optional media", () => {
      const result = planContinuityCarriers({
        manifest: manifest([dialogue("txt-line-1", 2), style("mat-noir", 1, "style-noir")]),
        profile: frameOnlyProfile(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("text");
      expect(plan.keyframeCarrierUsed).toBe(false);
      expect(plan.selectedMaterialIds).toEqual(["txt-line-1"]);
      expect(plan.coverage).toEqual({});
      expect(plan.optionalReductions).toEqual([
        {
          materialId: "mat-noir",
          reason: "text_mode_carries_no_media",
          message: "text mode carries no media references",
        },
      ]);
    });

    it("requires no reference carrier when there is nothing media-like to carry", () => {
      const result = planContinuityCarriers({
        manifest: manifest([dialogue("txt-line-1", 1, true)]),
        profile: profile(),
      });
      const plan = planned(result);
      expect(plan.mode).toBe("text");
      expect(plan.selectedMaterialIds).toEqual(["txt-line-1"]);
      expect(plan.optionalReductions).toEqual([]);
    });
  });

  describe("failures", () => {
    it("returns reference_unavailable for a required material without a content hash", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          material({
            materialId: "mat-lin",
            order: 1,
            semanticRole: "identity",
            required: true,
            contentHash: null,
          }),
        ]),
        profile: profile(),
      });
      const failure = failed(result);
      expect(failure.code).toBe("reference_unavailable");
      expect(failure.productionCode).toBe("reference_unavailable");
      expect(failure.recoverable).toBe(false);
      expect(failure.details.materialIds).toEqual(["mat-lin"]);
    });

    it("returns invalid_input for a gate-passed keyframe with no body", () => {
      const result = planContinuityCarriers({
        manifest: manifest([identity("mat-lin", 1, "char-lin")]),
        profile: frameOnlyProfile(),
        keyframe: { storyboardId: "sb-shot-1", subjectIds: ["char-lin"], gatePassed: true },
      });
      const failure = failed(result);
      expect(failure.code).toBe("invalid_input");
      expect(failure.details.storyboardId).toBe("sb-shot-1");
    });

    it("returns invalid_input when the keyframe contradicts a required first frame", () => {
      const result = planContinuityCarriers({
        manifest: manifest([firstFrame("mat-kf", 1, ["char-lin"])]),
        profile: frameOnlyProfile(),
        keyframe: keyframe({ contentHash: "sha-other-body" }),
      });
      const failure = failed(result);
      expect(failure.code).toBe("invalid_input");
      expect(failure.details.frameRejection).toBe("required_first_frame_conflicts_with_keyframe");
    });

    it("returns invalid_input for more than one required first or last frame", () => {
      const result = planContinuityCarriers({
        manifest: manifest([
          firstFrame("mat-kf-a", 1, ["char-lin"]),
          firstFrame("mat-kf-b", 2, ["char-lin"]),
        ]),
        profile: frameOnlyProfile(),
      });
      const failure = failed(result);
      expect(failure.code).toBe("invalid_input");
      expect(failure.details.firstFrames).toEqual(["mat-kf-a", "mat-kf-b"]);
    });

    it("returns invalid_input for a structurally invalid manifest or profile", () => {
      const duplicateIds = failed(
        planContinuityCarriers({
          manifest: manifest([
            identity("mat-lin", 1, "char-lin"),
            identity("mat-lin", 2, "char-yan"),
          ]),
          profile: profile(),
        }),
      );
      expect(duplicateIds.code).toBe("invalid_input");

      const badProfile = failed(
        planContinuityCarriers({
          manifest: manifest([identity("mat-lin", 1, "char-lin")]),
          profile: { profileId: "broken" } as unknown as CapabilityProfile,
        }),
      );
      expect(badProfile.code).toBe("invalid_input");
    });

    it("returns invalid_input when no declared mode can express the manifest", () => {
      const result = planContinuityCarriers({
        manifest: manifest([dialogue("txt-line-1", 1)]),
        profile: profile({ modes: ["first", "last"], exclusiveModePairs: [] }),
      });
      const failure = failed(result);
      expect(failure.code).toBe("invalid_input");
      expect(failure.message).toContain("declares no mode");
      expect(failure.details.referenceRejection).toBe("reference_mode_not_declared");
      expect(failure.details.frameRejection).toBe("no_gate_passed_keyframe");
    });
  });

  describe("determinism", () => {
    it("is deterministic and independent of manifest array order", () => {
      const build = (materials: MaterialRef[]) =>
        planContinuityCarriers({
          manifest: manifest(materials),
          profile: profile(),
          keyframe: keyframe(),
        });
      const materials = [
        identity("mat-lin", 2, "char-lin"),
        scene("mat-rooftop", 1, "scene-rooftop"),
        style("mat-noir", 3, "style-noir"),
        dialogue("txt-line-1", 4),
      ];
      const forward = planned(build(materials));
      const reversed = planned(build([...materials].reverse()));
      const repeated = planned(build(materials));
      expect(reversed).toEqual(forward);
      expect(repeated).toEqual(forward);
      expect(forward.selectedMaterialIds).toEqual([
        "mat-rooftop",
        "mat-lin",
        "mat-noir",
        "txt-line-1",
      ]);
      expect(forward.preservedConstraints).toContain(
        "required material is never reduced; only optional material may be reduced",
      );
    });
  });
});
