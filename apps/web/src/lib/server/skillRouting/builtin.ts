import type { SkillRouteRow, SkillRouteSlot } from "@markartland/shared";

/**
 * 内置路由行 — 逐条复刻矩阵落地前的硬编码取值（等价迁移，golden 测试锁定）：
 * - style_pack：原 promptGeneration.resolveStyle 的 `style-<artStyle>` 名称派生；
 * - genre_pack：原 flowGuardConfig.genreSkillCandidates 的字符串变换；
 * - general_technique：原分镜提示词硬编码 storyboard-prompt-techniques；
 * - workflow_skill：原 creativeDocumentTasks 六个 target → 技能名映射。
 *
 * admin 配置行按同 id shadow 本表（DELETE 覆盖行 = 重置内置）。
 * 新增画风/题材/工作流的支持 = 只加一行配置，核心代码零改动（达标检验）。
 */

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

const WORKFLOW_TARGETS: Array<[string, string]> = [
  ["skeleton", "story-skeleton"],
  ["strategy", "adaptation-strategy"],
  ["episode_script", "script-content"],
  ["shooting_plan", "director-plan"],
  ["storyboard_table", "storyboard-table"],
  ["derived_assets", "derive-assets"],
];

/**
 * Brief-sourced scenarios override only the three *planning* targets — what a
 * course outline, a campaign blueprint and a game blueprint say is entirely
 * different per domain. The production targets (shooting_plan,
 * storyboard_table, derived_assets) deliberately have no per-scenario row: they
 * turn a written script into shots and assets, which is the same job in every
 * domain, so they fall through to the generic `[targetKind]` ladder level.
 *
 * This is the extension point the matrix was built for — supporting a new
 * scenario workflow is adding rows here, not touching resolution code.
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
 * Production policy — the six responsibilities per scenario (J/K/L).
 * Each scenario registers a single policy skill, differentiated by targetKind
 * for the six responsibilities: validate, requirements, quality, compile,
 * material, generation.
 */
const SCENARIO_POLICY_RESPONSIBILITIES = [
  "validate",
  "requirements",
  "quality",
  "compile",
  "material",
  "generation",
] as const;

const SCENARIO_POLICY_SKILLS: Array<[string, string]> = [
  ["comic_drama", "comic-drama-production-policy"],
  ["game_promo", "game-promo-production-policy"],
  ["ad_series", "ad-series-production-policy"],
];

export const BUILTIN_SKILL_ROUTES: readonly SkillRouteRow[] = [
  ...STYLE_PACKS.map((style) => row("style_pack", style, { artStyle: style }, `style-${style}`)),
  ...GENRE_PACKS.map((genre) => row("genre_pack", genre, { genre }, `genre-${genre}`)),
  row(
    "general_technique",
    "storyboard",
    { targetKind: "storyboard" },
    "storyboard-prompt-techniques",
  ),
  // Most specific first is a documentation nicety only — the resolver walks the
  // declared ladder ([targetKind, projectType] then [targetKind]), so scenario
  // rows win over generic rows regardless of array order.
  ...SCENARIO_WORKFLOW_TARGETS.map(([projectType, target, skill]) =>
    row("workflow_skill", `${projectType}:${target}`, { targetKind: target, projectType }, skill),
  ),
  ...WORKFLOW_TARGETS.map(([target, skill]) =>
    row("workflow_skill", target, { targetKind: target }, skill),
  ),
  // Production policy routes — six responsibilities per scenario
  ...SCENARIO_POLICY_SKILLS.flatMap(([projectType, skillName]) => [
    // projectType-only fallback (ladder level ["projectType"])
    row("production_policy", projectType, { projectType }, skillName),
    // Six responsibility-specific routes (ladder level ["projectType", "targetKind"])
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
