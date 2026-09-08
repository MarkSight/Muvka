import type { SkillRouteDimension, SkillRouteSlot } from "@markartland/shared";

/**
 * Slot 声明 — 技能路由矩阵的固定骨架（决策管线四件套之①）。
 *
 * 每个 slot 声明它参与匹配的维度组合与显式访问顺序（最特殊 → 最一般，
 * first-hit）。铁律：设置界面渲染的层级 == 本文件声明的层级（UI 可见层数
 * 必须等于实际查找层数）；新增/调整层级只能改这里，禁止在消费方散写维度组合。
 *
 * 配置行的非空条件集必须恰好等于某一级的维度集，否则该行永远不可达 —
 * config.ts 在保存期拒绝这类行。
 */
export interface SkillRouteSlotDeclaration {
  slot: SkillRouteSlot;
  /** 未命中任何层级时：required 抛 skill_route_miss；否则返回 null（省略）。 */
  required: boolean;
  /** 访问顺序：每级一个维度集合，逐级 first-hit。 */
  ladder: readonly (readonly SkillRouteDimension[])[];
  /** 本 slot 的消费方（决策可解释与排障入口）。 */
  consumers: readonly string[];
}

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
  // Phase 5.4: extended slot declarations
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

/** 维度值归一：画风/题材历史上存在 `2d_flat_design` / `2-d-flat-design` 等写法。 */
export function normalizeRouteValue(dimension: SkillRouteDimension, value: string): string {
  if (dimension === "artStyle" || dimension === "genre") {
    return value.toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  return value.trim();
}

export function routeValuesEqual(
  dimension: SkillRouteDimension,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return normalizeRouteValue(dimension, a) === normalizeRouteValue(dimension, b);
}
