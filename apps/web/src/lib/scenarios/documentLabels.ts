import type { Dict } from "@/lib/i18n/dictionaries";

/**
 * Scenario-aware labels for the shared planning documents.
 *
 * The brief-sourced scenarios reuse the same three project-level documents
 * comic_drama uses (`skeleton`, `strategy`, and the episode list), because they
 * are the same rows in the same tables. What they are *called* is not the same
 * thing: a course project showing "故事骨架 / 改编策略 / 分集剧本" tells the user
 * they opened the wrong product.
 *
 * A scenario without an entry here keeps the base label, so comic_drama and
 * every admin-defined custom scenario are unaffected.
 */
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

export function scenarioDocumentLabel(
  t: Dict,
  scenarioId: string | null | undefined,
  slot: ScenarioDocumentSlot,
): string {
  const key = scenarioId ? SCENARIO_DOCUMENT_LABELS[scenarioId]?.[slot] : undefined;
  return key ? t[key] : t[slot];
}
