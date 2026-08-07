import {
  type LoopRecipe,
  LoopRecipeSchema,
  type LoopRecipeVariantAxis,
  LoopRecipeVariantAxisSchema,
} from "@markartland/shared";
import { z } from "zod";

const BatchRecipeSchema = LoopRecipeSchema.extend({
  hookTypeIds: z.array(z.string().min(1)).default([]),
  ctaVariantIds: z.array(z.string().min(1)).default([]),
});

type BatchRecipe = LoopRecipe & {
  hookTypeIds: string[];
  ctaVariantIds: string[];
};

type VariantDimension = LoopRecipeVariantAxis;

export type LoopRecipeVariantValidation =
  | { ok: true; recipe: BatchRecipe; deliveryCount: number }
  | { ok: false; code: "invalid_input"; issues: z.ZodIssue[] }
  | {
      ok: false;
      code: "variant_axis_conflict";
      conflictDimensions: VariantDimension[];
    }
  | { ok: false; code: "delivery_dimension_not_experimental"; dimension: "aspect" | "locale" };

function expandedDimensions(recipe: BatchRecipe): VariantDimension[] {
  const dimensions: VariantDimension[] = [];
  if (recipe.hookTypeIds.length > 1) dimensions.push("hook");
  if (recipe.narrativeStyleIds.length > 1 || recipe.sceneStyleIds.length > 1) {
    dimensions.push("style");
  }
  if (recipe.casting.pool.length > recipe.casting.total) dimensions.push("cast");
  if (recipe.ctaVariantIds.length > 1) dimensions.push("cta");
  if (recipe.durationTiers.length > 1) dimensions.push("duration");
  return dimensions;
}

export function validateLoopRecipeVariants(input: unknown): LoopRecipeVariantValidation {
  if (typeof input === "object" && input !== null) {
    const rawAxis = (input as Record<string, unknown>).variantAxis;
    if (rawAxis === "aspect" || rawAxis === "locale") {
      return { ok: false, code: "delivery_dimension_not_experimental", dimension: rawAxis };
    }
  }
  const parsed = BatchRecipeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_input", issues: parsed.error.issues };
  const recipe = parsed.data;
  const dimensions = expandedDimensions(recipe);
  if (dimensions.length > 1)
    return { ok: false, code: "variant_axis_conflict", conflictDimensions: dimensions };
  if (dimensions.length === 1 && dimensions[0] !== recipe.variantAxis) {
    return { ok: false, code: "variant_axis_conflict", conflictDimensions: dimensions };
  }
  return {
    ok: true,
    recipe,
    deliveryCount: recipe.count * recipe.aspects.length * recipe.locales.length,
  };
}

export function isLoopRecipeVariantAxis(value: unknown): value is LoopRecipeVariantAxis {
  return LoopRecipeVariantAxisSchema.safeParse(value).success;
}
