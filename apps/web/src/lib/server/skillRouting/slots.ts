/**
 * 技能路由矩阵的固定骨架（决策管线四件套之①）：声明每个 slot 参与匹配的维度组合与显式访问顺序。
 *
 * 数据通道：本文件 → resolver 的逐级 first-hit；`config.ts` 保存期用同一份声明判断行是否可达；
 * 设置界面按它渲染层级。
 * 不变量：设置界面渲染的层级必须等于这里的查找层级（UI 可见层数 == 实际查找层数）；新增或调整层级
 * 只能改本文件，禁止在消费方散写维度组合。配置行的非空条件集必须恰好等于某一级的维度集，
 * 否则该行永远不可达——`config.ts` 保存期拒绝这类行。
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md
 */
import type { SkillRouteDimension, SkillRouteSlot } from "@markartland/shared";

/** 一个 slot 的声明：是否必需、访问顺序（阶梯）与消费方清单。 */
export interface SkillRouteSlotDeclaration {
  slot: SkillRouteSlot;
  /** 未命中任何层级时：required 抛 skill_route_miss；否则返回 null（省略）。 */
  required: boolean;
  /** 访问顺序：每级一个维度集合，逐级 first-hit。 */
  ladder: readonly (readonly SkillRouteDimension[])[];
  /** 本 slot 的消费方（决策可解释与排障入口）。 */
  consumers: readonly string[];
}

/** 全部 slot 声明；`required: false` 的 slot 未命中时 resolver 返回 `null` 而不是抛错。 */
export const SKILL_ROUTE_SLOT_DECLARATIONS: Record<SkillRouteSlot, SkillRouteSlotDeclaration> = {
  style_pack: {
    slot: "style_pack",
    required: true,
    ladder: [
      ["targetKind", "artStyle", "modelRef"],
      ["targetKind", "artStyle"],
      ["artStyle", "modelRef"],
      ["artStyle"],
    ],
    consumers: ["promptGeneration.resolveStyle", "flowGuardConfig.styleCandidates"],
  },
  genre_pack: {
    slot: "genre_pack",
    required: true,
    ladder: [["genre", "projectType"], ["genre"]],
    consumers: ["flowGuardConfig.genreCandidates"],
  },
  general_technique: {
    slot: "general_technique",
    required: true,
    ladder: [["targetKind", "artStyle"], ["targetKind"]],
    consumers: ["promptGeneration.storyboardGeneralSkill"],
  },
  workflow_skill: {
    slot: "workflow_skill",
    required: true,
    ladder: [["targetKind", "projectType"], ["targetKind"]],
    consumers: ["creativeDocumentTasks.resolveCreativeDocumentTarget"],
  },
  // 扩展 slot 声明：教学、品牌、玩法，以及场景生产策略
  pedagogy_pack: {
    slot: "pedagogy_pack",
    required: false,
    ladder: [["projectType", "targetKind"], ["projectType"]],
    consumers: ["videoCourse.pedagogy"],
  },
  brand_guideline: {
    slot: "brand_guideline",
    required: false,
    ladder: [["projectType", "targetKind"], ["projectType"]],
    consumers: ["adSeries.brand"],
  },
  game_mechanic: {
    slot: "game_mechanic",
    required: false,
    ladder: [["projectType", "targetKind"], ["projectType"]],
    consumers: ["gameVideo.mechanics"],
  },
  production_policy: {
    slot: "production_policy",
    required: false,
    ladder: [["projectType", "targetKind"], ["projectType"]],
    consumers: [
      "productionScenarioRegistry.validate",
      "productionScenarioRegistry.planRequirements",
      "productionScenarioRegistry.qualityRequirements",
      "promptGeneration.compileProductionPrompt",
      "productionMaterialService.prepareMaterials",
      "productionSkillRunner.submitGeneration",
    ],
  },
};

/**
 * 维度值归一：画风/题材历史上存在 `2d_flat_design` / `2-d-flat-design` 等写法，统一去掉所有
 * 非字母数字字符并转小写；其余维度只 trim（大小写敏感，因为模型引用与项目类型是精确标识符）。
 */
export function normalizeRouteValue(dimension: SkillRouteDimension, value: string): string {
  if (dimension === "artStyle" || dimension === "genre") {
    return value.toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  return value.trim();
}

/** 两个条件值是否按维度归一后相等；任一为空即 `false`——空值不参与相等判定，也不等于另一个空值。 */
export function routeValuesEqual(
  dimension: SkillRouteDimension,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return normalizeRouteValue(dimension, a) === normalizeRouteValue(dimension, b);
}
