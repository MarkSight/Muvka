import { z } from "zod";

/**
 * 技能路由矩阵 — 共享契约。
 *
 * 一行 = 「某个技能位（slot）在某组条件下选用哪个技能」。四个生成侧 slot 覆盖
 * 全部由代码消费的技能选择点；聊天面的阶段可见性不在本矩阵（owner：
 * packages/agent workflowPolicy + 技能 frontmatter markartland 元数据）。
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md（决策管线四件套）。
 */
export const SKILL_ROUTE_SLOTS = [
  /** 项目画风 → style-* 风格包（单对象提示词 + FlowGuard 深防候选） */
  "style_pack",
  /** 项目题材 → genre-* 题材包（故事骨架伴随约束 + FlowGuard 候选） */
  "genre_pack",
  /** 生成对象 → 通用技法包（如分镜提示词技法） */
  "general_technique",
  /** 创作文档目标 → 执行工作流技能（确定性任务入口） */
  "workflow_skill",
  // Phase 5.4: extended slots for new scenarios
  /** 教学法包（视频课程场景） */
  "pedagogy_pack",
  /** 品牌指南（广告场景） */
  "brand_guideline",
  /** 游戏机制（游戏视频场景） */
  "game_mechanic",
  /** 生产策略（comic_drama/game_promo/ad_series 场景的生产六职责） */
  "production_policy",
] as const;

export type SkillRouteSlot = (typeof SKILL_ROUTE_SLOTS)[number];

/** 条件维度全集；每个 slot 实际参与的维度与访问顺序由 slot 声明唯一定义。 */
export const SKILL_ROUTE_DIMENSIONS = [
  "projectType",
  "targetKind",
  "artStyle",
  "genre",
  "modelRef",
] as const;

export type SkillRouteDimension = (typeof SKILL_ROUTE_DIMENSIONS)[number];

export interface SkillRouteConditions {
  projectType?: string | null;
  targetKind?: string | null;
  artStyle?: string | null;
  genre?: string | null;
  modelRef?: string | null;
}

export interface SkillRouteRow extends SkillRouteConditions {
  id: string;
  slot: SkillRouteSlot;
  skillName: string;
  sectionKey?: string | null;
  priority: number;
  enabled: boolean;
}

const condition = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .nullish()
  .transform((value) => (value ? value : null));

export const SkillRouteUpsertSchema = z.object({
  slot: z.enum(SKILL_ROUTE_SLOTS),
  projectType: condition,
  targetKind: condition,
  artStyle: condition,
  genre: condition,
  modelRef: condition,
  skillName: z.string().trim().min(1).max(120),
  sectionKey: condition,
  priority: z.number().int().min(-1000).max(1000).default(0),
  enabled: z.boolean().default(true),
});

export type SkillRouteUpsert = z.infer<typeof SkillRouteUpsertSchema>;

/** 决策记录（可解释性）：逐级 key 试探 + 最终选择。 */
export interface SkillRouteExplain {
  slot: SkillRouteSlot;
  context: SkillRouteConditions;
  ladder: Array<{
    level: readonly SkillRouteDimension[];
    /** skipped = 上下文缺少该级所需维度；miss = 无匹配行 */
    outcome: "hit" | "miss" | "skipped";
    matchedRowId: string | null;
    candidates: number;
  }>;
  chosen: { rowId: string; skillName: string; sectionKey: string | null } | null;
  decision: "use" | "miss";
}
