import { describe, expect, it } from "vitest";
import { CreativeTagsSchema } from "../script.js";

const tags = {
  purpose: "ua_creative",
  hookType: "unexpected_visual",
  hookVariantId: "hook-01",
  narrativeStyleId: "promo-narrative-cinematic-teaser",
  sceneStyleId: "style-2-d-flat-design",
  castRoles: ["lead:hero", "support:mage", "support:rival"],
  durationTier: "30",
  aspect: "16:9",
  gameplayProofKind: "clip",
  gameplayProofProvenance: "imported",
  ctaVariant: "download-now",
  audioTone: "impact-sync",
  engine: "ltx2",
  seed: "loop-seed-7",
};

describe("CreativeTagsSchema", () => {
  it("requires all fourteen attribution fields with provenance split", () => {
    expect(CreativeTagsSchema.parse(tags)).toEqual(tags);
    expect(
      CreativeTagsSchema.safeParse({
        ...tags,
        gameplayProofKind: "synth",
        gameplayProofProvenance: "synthesized",
      }).success,
    ).toBe(true);
  });

  it("does not fill missing tags with defaults", () => {
    const missing = { ...tags } as Record<string, unknown>;
    delete missing.hookVariantId;
    delete missing.seed;
    expect(CreativeTagsSchema.safeParse(missing).success).toBe(false);
  });

  it("preserves a changed hook variant for attribution", () => {
    expect(
      CreativeTagsSchema.parse({ ...tags, hookType: "tight_subject", hookVariantId: "hook-02" }),
    ).toMatchObject({
      hookType: "tight_subject",
      hookVariantId: "hook-02",
    });
  });
});
