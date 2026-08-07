import { describe, expect, it } from "vitest";
import { LoopRecipeSchema } from "../script.js";

const minimalRecipe = {
  name: "Character spotlight loop",
  count: 50,
  casting: {
    total: 3,
    leadCount: 1,
    supportCount: 2,
    pool: ["lead", "support-a", "support-b"],
  },
};

describe("LoopRecipeSchema", () => {
  it("parses the full loop contract and applies delivery-safe defaults", () => {
    const recipe = LoopRecipeSchema.parse(minimalRecipe);

    expect(recipe).toMatchObject({
      name: minimalRecipe.name,
      purpose: "ua_creative",
      count: 50,
      aspects: ["16:9", "9:16"],
      locales: ["zh", "en"],
      variantAxis: "hook",
      variantsPerClip: 1,
      maxRetries: 2,
      concurrency: 1,
      audio: { source: "ltx_sync", music: false },
      gameplayProof: { required: true, poolAssetIds: [] },
    });
    expect(recipe.casting).toMatchObject({
      rotation: "round_robin",
      seed: "default",
      noRepeatWithinN: 0,
    });
  });

  it("accepts the explicit 50 x 2 aspect x 2 locale contract", () => {
    const recipe = LoopRecipeSchema.parse({
      ...minimalRecipe,
      purpose: "official_trailer",
      narrativeStyleIds: ["promo-narrative-cinematic-teaser"],
      sceneStyleIds: ["style-2-d-flat-design"],
      formats: ["character_spotlight"],
      durationTiers: ["30"],
      aspects: ["16:9", "9:16"],
      locales: ["zh", "en"],
      variantAxis: "style",
      variantsPerClip: 3,
      gameplayProof: { required: true, poolAssetIds: ["gameplay-1"] },
      audio: { source: "ltx_sync", music: false, narration: false },
      overlay: { subtitles: true, gameName: true, cta: true },
      engineTier: "preview",
      maxRetries: 2,
      concurrency: 1,
    });

    expect(recipe.count * recipe.aspects.length * recipe.locales.length).toBe(200);
  });

  it("rejects over-limit loops, inconsistent casting totals, and music beds", () => {
    expect(LoopRecipeSchema.safeParse({ ...minimalRecipe, count: 201 }).success).toBe(false);
    expect(
      LoopRecipeSchema.safeParse({
        ...minimalRecipe,
        casting: { ...minimalRecipe.casting, supportCount: 1 },
      }).success,
    ).toBe(false);
    expect(
      LoopRecipeSchema.safeParse({ ...minimalRecipe, audio: { source: "ltx_sync", music: true } })
        .success,
    ).toBe(false);
  });
});
