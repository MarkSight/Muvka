import type { SkillRouteRow } from "@markartland/shared";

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

export const BUILTIN_SKILL_ROUTES: readonly SkillRouteRow[] = [
  ...STYLE_PACKS.map((style) => row("style_pack", style, { artStyle: style }, `style-${style}`)),
  ...GENRE_PACKS.map((genre) => row("genre_pack", genre, { genre }, `genre-${genre}`)),
  row(
    "general_technique",
    "storyboard",
    { targetKind: "storyboard" },
    "storyboard-prompt-techniques",
  ),
  ...WORKFLOW_TARGETS.map(([target, skill]) =>
    row("workflow_skill", target, { targetKind: target }, skill),
  ),
];
