import { describe, expect, it } from "vitest";
import { ClipBriefSchema } from "../script.js";

describe("ClipBriefSchema", () => {
  const baseBrief = {
    id: "clip-1",
    title: "The gate opens",
    narrativeStyleId: "promo-narrative-cinematic-teaser",
    sceneStyleId: "style-cinematic",
    hookType: "mystery",
    durationSec: 15,
    aspects: ["16:9", "9:16"],
    cta: "Enter the unknown",
  };

  it.each([
    ["ua_creative", "none", false, "gameplay_proof_required"],
    ["ua_creative", "imported", true, undefined],
    ["ua_creative", "synthesized", true, undefined],
    ["official_trailer", "none", false, "gameplay_proof_required"],
    ["official_trailer", "imported", true, undefined],
    ["official_trailer", "synthesized", false, "synthesized_proof_not_allowed"],
    ["social_short", "none", true, undefined],
    ["social_short", "imported", true, undefined],
    ["social_short", "synthesized", true, undefined],
  ] as const)(
    "enforces gameplay proof for %s with %s provenance",
    (purpose, provenance, valid, code) => {
      const result = ClipBriefSchema.safeParse({
        ...baseBrief,
        purpose,
        ...(provenance === "none"
          ? purpose === "social_short"
            ? { gameplayProofExemptionReason: "角色宣传片不展示对局" }
            : {}
          : {
              gameplayProofAssetId: "asset-gameplay-1",
              gameplayProofAtSec: 2,
              gameplayProofProvenance: provenance,
            }),
      });

      expect(result.success).toBe(valid);
      if (!valid && !result.success) {
        expect(result.error.issues.map((issue) => issue.message)).toContain(code);
      }
    },
  );

  it("requires a reason for a social_short gameplay-proof exemption", () => {
    const result = ClipBriefSchema.safeParse({ ...baseBrief, purpose: "social_short" });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toContain(
        "gameplay_proof_exemption_reason_required",
      );
    }
  });

  it("keeps gameplay proof within the first three seconds", () => {
    const result = ClipBriefSchema.safeParse({
      ...baseBrief,
      purpose: "ua_creative",
      gameplayProofAssetId: "asset-gameplay-1",
      gameplayProofAtSec: 4,
      gameplayProofProvenance: "imported",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toContain(
        "gameplay_proof_too_late",
      );
    }
  });

  it("parses a recipe with stable editable defaults", () => {
    expect(
      ClipBriefSchema.parse({
        ...baseBrief,
        purpose: "social_short",
        gameplayProofExemptionReason: "角色宣传片不展示对局",
      }),
    ).toMatchObject({
      castAssetIds: [],
      sceneAssetIds: [],
      newSettingNote: "",
      status: "draft",
    });
  });

  it("rejects an unsupported lifecycle status", () => {
    expect(() =>
      ClipBriefSchema.parse({
        ...baseBrief,
        purpose: "social_short",
        gameplayProofExemptionReason: "角色宣传片不展示对局",
        status: "published",
      }),
    ).toThrow();
  });
});
