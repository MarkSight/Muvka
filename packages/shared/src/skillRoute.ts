/**
 * 定义技能路由矩阵的 slot、匹配维度、配置行与解释结果。
 *
 * 一行 = 「某个技能位（slot）在某组条件下选用哪个技能」。四个生成侧 slot 覆盖
 * 全部由代码消费的技能选择点；聊天面的阶段可见性不在本矩阵（owner：
 * packages/agent workflowPolicy + 技能 frontmatter markartland 元数据）。
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md（决策管线四件套）。
 */
import { z } from "zod";

/** 路由矩阵支持的 slot 全集：前四个由生成链路消费，后四个是场景扩展；每个 slot 参与的维度与访问顺序由 `SKILL_ROUTE_SLOT_DECLARATIONS` 定义。 */
export const SKILL_ROUTE_SLOTS = [
  /** 项目画风 → style-* 风格包（单对象提示词 + FlowGuard 深防候选） */
  "style_pack",
  /** 项目题材 → genre-* 题材包（故事骨架伴随约束 + FlowGuard 候选） */
  "genre_pack",
  /** 生成对象 → 通用技法包（如分镜提示词技法） */
  "general_technique",
  /** 创作文档目标 → 执行工作流技能（确定性任务入口） */
  "workflow_skill",
  // 后续扩展的场景 slot，保持与基础生成 slot 同一矩阵。
  /** 教学法包（视频课程场景） */
  "pedagogy_pack",
  /** 品牌指南（广告场景） */
  "brand_guideline",
  /** 游戏机制（游戏视频场景） */
  "game_mechanic",
  /** 生产策略（comic_drama/game_promo/ad_series 场景的生产六职责） */
  "production_policy",
] as const;

/** 路由矩阵支持的全部决策位置。 */
export type SkillRouteSlot = (typeof SKILL_ROUTE_SLOTS)[number];

/** 条件维度全集；每个 slot 实际参与的维度与访问顺序由 slot 声明唯一定义。 */
export const SKILL_ROUTE_DIMENSIONS = [
  "projectType",
  "targetKind",
  "artStyle",
  "genre",
  "modelRef",
] as const;

/** 可参与路由匹配的上下文维度。 */
export type SkillRouteDimension = (typeof SKILL_ROUTE_DIMENSIONS)[number];

/** 一条路由可声明的可选条件；`null` 与缺省都表示不限制该维度。 */
export interface SkillRouteConditions {
  projectType?: string | null;
  targetKind?: string | null;
  artStyle?: string | null;
  genre?: string | null;
  modelRef?: string | null;
}

/** 按 slot、条件、优先级和启用状态保存的一条技能路由。 */
export interface SkillRouteRow extends SkillRouteConditions {
  /** 行 id；DB 行与内置行同 id 时，DB 行覆盖内置行。 */
  id: string;
  slot: SkillRouteSlot;
  /** 目标技能名；命中后不再向下层试探，技能不存在或被禁用按错误处理。 */
  skillName: string;
  /** 技能内的分节键；null 表示整份技能。 */
  sectionKey?: string | null;
  /** 同级候选按它降序取第一条；同优先级多行算配置歧义，运行期会失败关闭。 */
  priority: number;
  /** 为 false 的行不参与匹配。 */
  enabled: boolean;
}

/** 将空字符串归一为 `null`，使空值与未设置条件具有相同匹配语义。 */
const condition = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .nullish()
  .transform((value) => (value ? value : null));

/** 路由创建与更新共用的输入契约；缺省优先级为 0，缺省启用。 */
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

/** 通过 `SkillRouteUpsertSchema` 校验后的可写路由字段。 */
export type SkillRouteUpsert = z.infer<typeof SkillRouteUpsertSchema>;

/** 决策记录（可解释性）：逐级 key 试探 + 最终选择。 */
export interface SkillRouteExplain {
  slot: SkillRouteSlot;
  /** 本次匹配用到的上下文快照，只含路由关心的维度。 */
  context: SkillRouteConditions;
  ladder: Array<{
    level: readonly SkillRouteDimension[];
    /** 该级的结论：无匹配行是 `miss`，上下文缺该级所需维度是 `skipped`。 */
    outcome: "hit" | "miss" | "skipped";
    matchedRowId: string | null;
    /** 该级参与比较的候选行数。 */
    candidates: number;
  }>;
  /** 命中的行与技能；null 表示整条阶梯都没命中。 */
  chosen: { rowId: string; skillName: string; sectionKey: string | null } | null;
  decision: "use" | "miss";
}
