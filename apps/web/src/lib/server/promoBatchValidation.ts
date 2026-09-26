/**
 * 批次配方的准入校验：判定一次循环实验到底在哪个维度上做变体。
 *
 * 数据通道：`batches` 路由（校验与建批次两条路径）→ 本模块 → 冲突维度或交付数量返回给调用方。
 * 边界：只判定不落库；选角序列由 `casting` 与批次命令负责，本模块不生成。
 * 不变量：
 *   1. 被 `promoLiteralBoundaries.test.ts` 按源码文本扫描：不得出现带中文的字符串相等比较。
 *   2. 画幅（aspect）与语言（locale）是交付维度，不得当作实验轴；一次只允许一个实验维度。
 */

import {
  type LoopRecipe,
  LoopRecipeSchema,
  type LoopRecipeVariantAxis,
  LoopRecipeVariantAxisSchema,
} from "@markartland/shared";
import { z } from "zod";

/** 共享配方加两个运行期变体列表；字段缺失时默认空数组，等于该维度不参与变体。 */
const BatchRecipeSchema = LoopRecipeSchema.extend({
  hookTypeIds: z.array(z.string().min(1)).default([]),
  ctaVariantIds: z.array(z.string().min(1)).default([]),
});

type BatchRecipe = LoopRecipe & {
  hookTypeIds: string[];
  ctaVariantIds: string[];
};

type VariantDimension = LoopRecipeVariantAxis;

/**
 * 校验结果。失败分三类：`invalid_input` 带 zod issues；`variant_axis_conflict` 带实际展开出的
 * 全部维度；`delivery_dimension_not_experimental` 带被误用为实验轴的交付维度。
 * 成功时 `deliveryCount` 是这一批要产出的成片数（配方数 × 画幅数 × 语言数）。
 */
export type LoopRecipeVariantValidation =
  | { ok: true; recipe: BatchRecipe; deliveryCount: number }
  | { ok: false; code: "invalid_input"; issues: z.ZodIssue[] }
  | {
      ok: false;
      code: "variant_axis_conflict";
      conflictDimensions: VariantDimension[];
    }
  | { ok: false; code: "delivery_dimension_not_experimental"; dimension: "aspect" | "locale" };

/**
 * 从配方推出的实际展开维度。
 *
 * 列表长度大于 1 才算展开（单元素列表没有变异）；选角维度看轮换池是否大于本片需要的人数——
 * 池子更大才可能排出不同阵容。顺序只影响冲突报错里的维度排列。
 */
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

/**
 * 校验配方并给出一致的实验维度。
 *
 * 检查顺序有讲究：先挡交付维度（画幅、语言），再走 schema，最后判维度冲突——这样把画幅写进
 * `variantAxis` 的请求会拿到明确的 `delivery_dimension_not_experimental`，而不是含糊的 schema 错误。
 * 配方声明的轴必须与列表实际展开出的唯一维度一致，否则按冲突返回。纯函数，不改输入。
 */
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

/** 类型守卫：只认实验轴的取值，交付维度不算。 */
export function isLoopRecipeVariantAxis(value: unknown): value is LoopRecipeVariantAxis {
  return LoopRecipeVariantAxisSchema.safeParse(value).success;
}
