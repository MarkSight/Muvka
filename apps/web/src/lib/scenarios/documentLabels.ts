/**
 * 共享规划文档的场景化标签。
 *
 * brief 型场景与 comic_drama 用的是同三份项目级文档（`skeleton`、`strategy` 与分集列表），本质是同一批表
 * 里的同一批行；但叫法不能一样——课程项目里显示「故事骨架 / 改编策略 / 分集剧本」会让用户以为开错了产品。
 * 边界：表里没有条目的场景保持基础标签（comic_drama 与所有管理端自定义场景都不受影响）。
 * 注意表里存的是 i18n 字典键，不是文案本身。
 */

import type { Dict } from "@/lib/i18n/dictionaries";

/** 共享规划文档的槽位；前三个对应三份项目级文档，`branchGraph` 只有分支场景会用到。 */
export type ScenarioDocumentSlot = "skeleton" | "strategy" | "episodeScripts" | "branchGraph";

const SCENARIO_DOCUMENT_LABELS: Record<
  string,
  Partial<Record<ScenarioDocumentSlot, keyof Dict>>
> = {
  video_course: {
    skeleton: "docCourseOutline",
    strategy: "docTeachingStrategy",
    episodeScripts: "docLessonScripts",
  },
  ad_series: {
    skeleton: "docCampaignBlueprint",
    strategy: "docChannelStrategy",
    episodeScripts: "docSpotScripts",
  },
  game_video: {
    skeleton: "docGameBlueprint",
    strategy: "docGameContentStrategy",
    episodeScripts: "docPathScripts",
    branchGraph: "docBranchStructure",
  },
  game_promo: {
    skeleton: "docGamePromoWorldBible",
    strategy: "docGamePromoNarrativeStrategy",
    episodeScripts: "docGamePromoClipPlan",
  },
};

/**
 * 取某个场景下某个文档槽位的标签。
 *
 * `scenarioId` 为 null/undefined、或该场景对槽位没有专门叫法时，回落用槽位名本身作字典键的基础标签
 * （字典里有 `skeleton`/`strategy`/`episodeScripts`/`branchGraph`）。
 */
export function scenarioDocumentLabel(
  t: Dict,
  scenarioId: string | null | undefined,
  slot: ScenarioDocumentSlot,
): string {
  const key = scenarioId ? SCENARIO_DOCUMENT_LABELS[scenarioId]?.[slot] : undefined;
  return key ? t[key] : t[slot];
}
