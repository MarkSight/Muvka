import { describe, expect, it } from "vitest";
import { validateLoopRecipeVariants } from "./promoBatchValidation";

const baseRecipe = {
  name: "Loop",
  count: 50,
  casting: {
    total: 3,
    leadCount: 1,
    supportCount: 2,
    pool: ["a", "b", "c"],
  },
};

describe("promo batch variant validation", () => {
  it("accepts one selected experimental axis", () => {
    const result = validateLoopRecipeVariants({
      ...baseRecipe,
      variantAxis: "style",
      narrativeStyleIds: ["style-a", "style-b"],
      durationTiers: [30],
    });

    expect(result).toMatchObject({ ok: true, deliveryCount: 200 });
  });

  it("rejects two expanded axes and names both conflicts", () => {
    const result = validateLoopRecipeVariants({
      ...baseRecipe,
      variantAxis: "hook",
      narrativeStyleIds: ["style-a", "style-b"],
      durationTiers: [15, 30],
    });

    expect(result).toEqual({
      ok: false,
      code: "variant_axis_conflict",
      conflictDimensions: ["style", "duration"],
    });
  });

  it("does not flag locked dimensions with a single value", () => {
    const result = validateLoopRecipeVariants({
      ...baseRecipe,
      variantAxis: "hook",
      narrativeStyleIds: ["style-a"],
      durationTiers: [30],
    });

    expect(result).toMatchObject({ ok: true });
  });
});
