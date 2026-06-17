/**
 * Scenario registry — the abstraction that lets one agent engine serve many
 * workflows. A "scenario" is keyed by `projects.projectType` (which already
 * exists and defaults to "comic_drama"), so no schema change is needed.
 *
 * Design contract: the `comic_drama` scenario must reproduce today's behavior
 * exactly — same nav, same docked-panel stages, and (server-side) the same
 * frozen agent prompt. It therefore leaves `rolePrompt` undefined so the engine
 * keeps using DEFAULT_ROLE_PROMPT and the prefix cache is untouched.
 *
 * This module is intentionally free of React/Node imports so it can be used
 * from both client components (nav, picker) and server code (agent prompt).
 */

export interface ScenarioStage {
  /** Route segment under /p/[projectId]/ — e.g. "novel". */
  id: string;
  /** Key into the i18n dictionary for the nav label. */
  labelKey: string;
  /** Lucide icon name; mapped to a component in the UI layer. */
  icon: string;
  /** Whether the docked AgentChatPanel appears on this stage. */
  panel: boolean;
  /** Optional: a content count from /overview that marks this stage "started". */
  countKey?: OverviewCountKey;
}

export type OverviewCountKey =
  | "chapters"
  | "scriptEpisodes"
  | "storyboards"
  | "canvases"
  | "assets"
  | "tasks";

export interface Scenario {
  /** Matches projects.projectType. */
  id: string;
  nameKey: string;
  descriptionKey: string;
  /** Lucide icon name for the scenario picker. */
  icon: string;
  /** false → shown in the picker as a preview but not yet selectable. */
  available: boolean;
  stages: ScenarioStage[];
  /**
   * Optional per-scenario agent role prompt (server-side). When omitted the
   * engine keeps using DEFAULT_ROLE_PROMPT, so comic_drama stays byte-for-byte
   * identical.
   */
  rolePrompt?: string;
  /**
   * Reserved: restrict the agent's skill pack to skills carrying these tags.
   * Not yet enforced (skills have no tags today); omitting = all enabled skills.
   */
  skillTags?: string[];
}

export const DEFAULT_SCENARIO_ID = "comic_drama";

/** The current, fully-built workflow: novel → script → production → video. */
const COMIC_DRAMA: Scenario = {
  id: "comic_drama",
  nameKey: "scenario_comic_drama",
  descriptionKey: "scenario_comic_drama_desc",
  icon: "clapperboard",
  available: true,
  stages: [
    // Agent leads the nav — it's the scenario console that guides everything.
    { id: "agent", labelKey: "agent", icon: "bot", panel: false },
    { id: "novel", labelKey: "novel", icon: "book-open", panel: true, countKey: "chapters" },
    {
      id: "script",
      labelKey: "script",
      icon: "scroll-text",
      panel: true,
      countKey: "scriptEpisodes",
    },
    {
      id: "production",
      labelKey: "production",
      icon: "clapperboard",
      panel: true,
      countKey: "storyboards",
    },
    {
      id: "canvas",
      labelKey: "canvas",
      icon: "layout-dashboard",
      panel: false,
      countKey: "canvases",
    },
    { id: "tasks", labelKey: "tasks", icon: "list-checks", panel: false, countKey: "tasks" },
    { id: "skills", labelKey: "skills", icon: "sparkles", panel: false },
    { id: "assets", labelKey: "assets", icon: "boxes", panel: false, countKey: "assets" },
  ],
};

/**
 * Future scenarios — previewed in the picker so the multi-scenario design is
 * visible, but not yet selectable. Their pipelines (stages/skills) are built in
 * Phase 3; until then they carry no stages so nothing tries to render a route
 * or i18n label that doesn't exist.
 */
const VIDEO_COURSE: Scenario = {
  id: "video_course",
  nameKey: "scenario_video_course",
  descriptionKey: "scenario_video_course_desc",
  icon: "graduation-cap",
  available: false,
  stages: [],
};

const AD_SERIES: Scenario = {
  id: "ad_series",
  nameKey: "scenario_ad_series",
  descriptionKey: "scenario_ad_series_desc",
  icon: "megaphone",
  available: false,
  stages: [],
};

export const SCENARIOS: Scenario[] = [COMIC_DRAMA, VIDEO_COURSE, AD_SERIES];

/** Resolve a scenario by id, falling back to the default (comic_drama). */
export function getScenario(id: string | null | undefined): Scenario {
  return SCENARIOS.find((s) => s.id === id) ?? COMIC_DRAMA;
}

export function listScenarios(): Scenario[] {
  return SCENARIOS;
}
