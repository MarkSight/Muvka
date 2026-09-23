import { describe, expect, it } from "vitest";
import { planAssetGeneration } from "./assetGenerationPolicy";

function asset(type: "character" | "scene" | "prop") {
  const fields =
    type === "character"
      ? { face: "窄脸", immutableTraits: ["右眼下泪痣"] }
      : type === "scene"
        ? { topology: "单侧站台", anchors: ["东侧挂钟"] }
        : { geometry: "圆形齿环", interactionConstraints: ["只能开启站长室"] };
  return {
    id: `${type}-1`,
    type,
    structured: {
      visualSpec: {
        version: 1,
        kind: type,
        canonicalName: `${type} canonical`,
        aliases: [],
        sourceRefs: [],
        ...fields,
      },
    },
  };
}

describe("asset generation policy", () => {
  it.each([
    ["character", "identity"],
    ["scene", "scene"],
    ["prop", "prop"],
  ] as const)(
    "uses %s visualSpec as required %s text evidence for initial generation",
    (type, role) => {
      const result = planAssetGeneration({ asset: asset(type) });
      expect(result).toMatchObject({
        ok: true,
        value: {
          mode: "initial",
          semanticRole: role,
          manifest: {
            materials: [{ modality: "text", semanticRole: role, required: true }],
          },
        },
      });
    },
  );

  it("defaults to preserve_identity when a canonical image exists", () => {
    const result = planAssetGeneration({
      asset: asset("character"),
      canonicalImage: { candidateId: "candidate-1", contentHash: "sha256-image", revision: 3 },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        mode: "preserve_identity",
        manifest: {
          materials: [
            {
              candidateId: "candidate-1",
              revision: 3,
              contentHash: "sha256-image",
              semanticRole: "identity",
              required: true,
            },
          ],
        },
      },
    });
  });

  it("fails closed when a required canonical image lacks a content hash", () => {
    expect(
      planAssetGeneration({
        asset: asset("scene"),
        canonicalImage: { candidateId: "candidate-1", contentHash: null },
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable" });
  });

  it("requires strict confirmation and current selection for replace_identity", () => {
    const base = {
      asset: asset("prop"),
      canonicalImage: { candidateId: "candidate-current", contentHash: "sha-current" },
      requestedMode: "replace_identity" as const,
      expectedSelectedCandidateId: "candidate-current",
    };
    expect(planAssetGeneration({ ...base, confirmed: "true" })).toMatchObject({
      ok: false,
      code: "replace_confirmation_required",
    });
    expect(
      planAssetGeneration({
        ...base,
        confirmed: true,
        expectedSelectedCandidateId: "candidate-stale",
      }),
    ).toMatchObject({ ok: false, code: "selected_candidate_changed" });
    expect(planAssetGeneration({ ...base, confirmed: true })).toMatchObject({
      ok: true,
      value: {
        mode: "replace_identity",
        manifest: { materials: [{ modality: "text", semanticRole: "prop", required: true }] },
      },
    });
  });

  it("does not coerce a missing or future visualSpec into empty initial evidence", () => {
    expect(
      planAssetGeneration({ asset: { id: "character-1", type: "character", structured: {} } }),
    ).toMatchObject({ ok: false, code: "visual_spec_unavailable" });
    expect(
      planAssetGeneration({
        asset: {
          id: "character-1",
          type: "character",
          structured: { visualSpec: { version: 2 } },
        },
      }),
    ).toMatchObject({ ok: false, code: "visual_spec_unavailable" });
  });
});
