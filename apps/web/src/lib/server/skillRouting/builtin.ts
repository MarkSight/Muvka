/**
 * 内置技能路由行：逐条复刻技能路由矩阵落地前的硬编码取值（等价迁移，golden 测试锁定）：
 * - style_pack：原 promptGeneration.resolveStyle 的 `style-<artStyle>` 名称派生；
 * - genre_pack：原 flowGuardConfig.genreSkillCandidates 的字符串变换；
 * - general_technique：原分镜提示词硬编码 storyboard-prompt-techniques；
 * - workflow_skill：原 creativeDocumentTasks 六个 target → 技能名映射。
 *
 * 数据通道：本模块 → `resolver.effectiveSkillRoutes` → 各消费方；DB 行按同 id shadow 本表
 * （删除覆盖行 = 恢复内置默认）。
 * 不变量：每行的条件组必须恰好落在其 slot 声明的某个访问层级，且 skillName 在技能库里存在且启用
 * （`skillRouting.test.ts` 逐行校验）。
 * 达标检验：新增画风/题材/工作流的支持 = 只加一行配置，核心代码零改动。
 */
import type { SkillRouteRow, SkillRouteSlot } from "@markartland/shared";

/** 造一行内置路由的公共骨架：id 固定为 `builtin:<slot>:<key>`，条件缺省全空、优先级 0、启用。 */
function row(
  slot: SkillRouteRow["slot"],
  key: string,
  conditions: Partial<SkillRouteRow>,
  skillName: string,
): SkillRouteRow {
  return {
    id: `builtin:${slot}:${key}`,
    slot,
    projectType: null,
    targetKind: null,
    artStyle: null,
    genre: null,
    modelRef: null,
    sectionKey: null,
    priority: 0,
    enabled: true,
    ...conditions,
    skillName,
  };
}

/**
 * 11 个画风包名。取值来自技能库目录名；`style_pack` 行的技能名由 `style-<artStyle>` 派生，
 * 具体名称以 `packages/skills/library` 下真实存在的技能为准（golden 测试锁定）。
 */
const STYLE_PACKS = [
  "2-d-90s-japanese-anime",
  "2-d-chinese-guofeng",
  "2-d-flat-design",
  "2-d-mature-urban-romance",
  "3-d-anime-render",
  "3-d-chinese-traditional",
  "3-d-clay-stopmotion",
  "3-d-guofeng-cyber",
  "realpeople-ancient-chinese",
  "realpeople-modern-city",
  "realpeople-urban-modern",
];

/** 12 个题材包名；`genre_pack` 行的技能名由 `genre-<genre>` 派生。 */
const GENRE_PACKS = [
  "comedy-humor",
  "coming-of-age",
  "family-warmth",
  "historical-epic",
  "horror-supernatural",
  "hot-blooded-action",
  "mystery-thriller",
  "psychological-drama",
  "scifi-post-apocalypse",
  "sweet-romance-novel",
  "urban-workplace-drama",
  "xianxia-fantasy",
];

/** 通用工作流 target → 技能名：复刻矩阵落地前 creativeDocumentTasks 的六个硬编码映射。 */
const WORKFLOW_TARGETS: Array<[string, string]> = [
  ["skeleton", "story-skeleton"],
  ["strategy", "adaptation-strategy"],
  ["episode_script", "script-content"],
  ["shooting_plan", "director-plan"],
  ["storyboard_table", "storyboard-table"],
  ["derived_assets", "derive-assets"],
];

/**
 * 来源（brief）场景只覆盖三个「策划」target——课程大纲、广告蓝图、游戏蓝图在不同领域内容完全不同。
 * 生产类 target（shooting_plan、storyboard_table、derived_assets）刻意没有 per-scenario 行：
 * 它们把写好的剧本变成镜头和素材，在各领域是同一件事，因此落到通用的 `[targetKind]` 层级。
 *
 * 这就是矩阵预留的扩展点——支持一个新场景工作流 = 在这里加行，不动解析代码。
 */
const SCENARIO_WORKFLOW_TARGETS: Array<[string, string, string]> = [
  ["video_course", "skeleton", "course-outline"],
  ["video_course", "strategy", "course-teaching-strategy"],
  ["video_course", "episode_script", "lesson-script"],
  ["ad_series", "skeleton", "ad-campaign-blueprint"],
  ["ad_series", "strategy", "ad-channel-strategy"],
  ["ad_series", "episode_script", "ad-spot-script"],
  ["game_video", "skeleton", "game-video-blueprint"],
  ["game_video", "strategy", "game-content-strategy"],
  ["game_video", "episode_script", "gameplay-beat-script"],
  ["game_video", "branch_graph", "game-branch-design"],
  ["game_video", "branch_assembly", "game-branch-assembly"],
  ["game_promo", "skeleton", "promo-world-bible"],
  ["game_promo", "strategy", "promo-narrative-strategy"],
  ["game_promo", "episode_script", "promo-clip-script"],
];

/**
 * 生产策略——每个场景（J/K/L）的六项职责。每个场景注册一个策略技能，
 * 用 targetKind 区分 validate、requirements、quality、compile、material、generation 六项职责。
 */
const SCENARIO_POLICY_RESPONSIBILITIES = [
  "validate",
  "requirements",
  "quality",
  "compile",
  "material",
  "generation",
] as const;

/** 场景 → 生产策略技能名；技能必须真实存在且启用（golden 测试校验）。 */
const SCENARIO_POLICY_SKILLS: Array<[string, string]> = [
  ["comic_drama", "comic-drama-production-policy"],
  ["game_promo", "game-promo-production-policy"],
  ["ad_series", "ad-series-production-policy"],
];

/**
 * 全部内置路由行。DB 同 id 行覆盖这里的内置行（DELETE 覆盖行 = 恢复内置默认）。
 * 行的非空条件组合必须恰好落在该 slot 声明的某一访问层级，否则永远匹配不到；
 * 每条内置行指向的技能必须存在且启用（`skillRouting.test.ts` 逐行校验）。
 */
export const BUILTIN_SKILL_ROUTES: readonly SkillRouteRow[] = [
  ...STYLE_PACKS.map((style) => row("style_pack", style, { artStyle: style }, `style-${style}`)),
  ...GENRE_PACKS.map((genre) => row("genre_pack", genre, { genre }, `genre-${genre}`)),
  row(
    "general_technique",
    "storyboard",
    { targetKind: "storyboard" },
    "storyboard-prompt-techniques",
  ),
  // 「更特殊的在前」只是书写方便——resolver 按声明阶梯（先 [targetKind, projectType] 再 [targetKind]）走，
  // 因此场景行无论数组顺序如何都优先于通用行
  ...SCENARIO_WORKFLOW_TARGETS.map(([projectType, target, skill]) =>
    row("workflow_skill", `${projectType}:${target}`, { targetKind: target, projectType }, skill),
  ),
  ...WORKFLOW_TARGETS.map(([target, skill]) =>
    row("workflow_skill", target, { targetKind: target }, skill),
  ),
  // 生产策略路由——每个场景六项职责
  ...SCENARIO_POLICY_SKILLS.flatMap(([projectType, skillName]) => [
    // 只带 projectType 的兜底行（阶梯层级 ["projectType"]）
    row("production_policy", projectType, { projectType }, skillName),
    // 六条按职责细分的行（阶梯层级 ["projectType", "targetKind"]）
    ...SCENARIO_POLICY_RESPONSIBILITIES.map((responsibility) =>
      row(
        "production_policy",
        `${projectType}:${responsibility}`,
        { projectType, targetKind: responsibility, sectionKey: responsibility },
        skillName,
      ),
    ),
  ]),
];
