/**
 * Scenario registry — builtin scenario configurations plus the pure
 * composition that turns a ScenarioConfig into a renderable Scenario.
 *
 * Ownership split:
 * - Stage capability metadata (label/icon/countKey) lives ONLY in catalog.ts.
 * - Builtin scenario compositions (factory defaults) live here.
 * - Admin overrides/custom scenarios live in the scenario_configs table and
 *   shadow builtins by id; merging happens in the server resolver
 *   (@/lib/server/scenarios), never here.
 *
 * Design contract: the builtin `comic_drama` composition must reproduce the
 * original fixed behavior exactly — same nav order, same docked-panel stages,
 * `/novel` entry, no rolePrompt override and no skill filter (so the frozen
 * agent prompt stays byte-for-byte identical and the prefix cache is
 * untouched).
 *
 * This module is intentionally free of React/Node imports so it can be used
 * from both client components (nav, picker fallback) and server code.
 */

import type { ScenarioConfig } from "@markartland/shared";
import { type OverviewCountKey, STAGE_CAPABILITIES, findStageCapability } from "./catalog";

export type { OverviewCountKey };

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

/** A composed, renderable scenario (config × capability catalog). */
export interface Scenario {
  /** Matches projects.projectType. */
  id: string;
  /** Plain display name; builtin non-overridden scenarios prefer `nameKey`. */
  name: string;
  description: string;
  /** i18n keys — present only for builtin scenarios without an admin override. */
  nameKey?: string;
  descriptionKey?: string;
  /** Lucide icon name for the scenario picker. */
  icon: string;
  /** Derived: has at least one composed stage, so projects can be created. */
  available: boolean;
  /** Landing stage after project creation / card click. */
  entryStageId: string;
  stages: ScenarioStage[];
  /** Skill names injected for this scenario's agent; empty = all enabled skills. */
  skills: string[];
  /** Optional agent role prompt override (server-side); null = engine default. */
  rolePrompt: string | null;
}

export const DEFAULT_SCENARIO_ID = "comic_drama";

/** Entry used when even the comic_drama fallback has to answer (D10). */
export const DEFAULT_ENTRY_STAGE_ID = "novel";

/** The current, fully-built workflow: novel → script → production → video. */
const COMIC_DRAMA: ScenarioConfig = {
  id: "comic_drama",
  name: "Comic drama",
  description: "Novel → script → production → video",
  icon: "clapperboard",
  published: true,
  entryStageId: "novel",
  stages: [
    // Agent leads the nav — it's the scenario console that guides everything.
    { id: "agent", panel: false },
    { id: "novel", panel: true },
    { id: "script", panel: true },
    { id: "production", panel: true },
    { id: "canvas", panel: false },
    { id: "tasks", panel: false },
    { id: "skills", panel: false },
    { id: "assets", panel: false },
  ],
  skills: [],
  rolePrompt: null,
};

/**
 * Future scenarios — published as previews (no stages → not selectable) so the
 * multi-scenario entry stays visible. An admin can turn either into a real
 * scenario by composing stages for it in Settings → Scenarios.
 */
const VIDEO_COURSE: ScenarioConfig = {
  id: "video_course",
  name: "Video course",
  description: "Outline → lessons → slides → video",
  icon: "graduation-cap",
  published: true,
  entryStageId: null,
  stages: [],
  skills: [],
  rolePrompt: null,
};

const AD_SERIES: ScenarioConfig = {
  id: "ad_series",
  name: "Ad series",
  description: "Brief → concepts → variants → video",
  icon: "megaphone",
  published: true,
  entryStageId: null,
  stages: [],
  skills: [],
  rolePrompt: null,
};

export const BUILTIN_SCENARIOS: ScenarioConfig[] = [COMIC_DRAMA, VIDEO_COURSE, AD_SERIES];

export function findBuiltinScenario(id: string | null | undefined): ScenarioConfig | undefined {
  return BUILTIN_SCENARIOS.find((s) => s.id === id);
}

/**
 * Compose a config against the capability catalog. Stage ids that no longer
 * exist in the catalog are dropped (D5) so a stale stored row can never render
 * a route that doesn't exist.
 */
export function composeScenario(
  config: ScenarioConfig,
  options?: { builtinDisplay?: boolean },
): Scenario {
  const stages: ScenarioStage[] = [];
  for (const stage of config.stages) {
    const capability = findStageCapability(stage.id);
    if (!capability) continue;
    stages.push({
      id: capability.id,
      labelKey: capability.labelKey,
      icon: capability.icon,
      panel: stage.panel,
      countKey: capability.countKey,
    });
  }
  const entryStageId =
    config.entryStageId && stages.some((stage) => stage.id === config.entryStageId)
      ? config.entryStageId
      : (stages[0]?.id ?? DEFAULT_ENTRY_STAGE_ID);
  return {
    id: config.id,
    name: config.name,
    description: config.description,
    ...(options?.builtinDisplay
      ? { nameKey: `scenario_${config.id}`, descriptionKey: `scenario_${config.id}_desc` }
      : {}),
    icon: config.icon,
    available: stages.length > 0,
    entryStageId,
    stages,
    skills: config.skills,
    rolePrompt: config.rolePrompt ?? null,
  };
}

/**
 * Builtin-only resolution — the client-side fallback while the server-resolved
 * scenario is loading, and the base layer under DB overrides. Unknown ids fall
 * back to comic_drama, which keeps legacy projects working.
 */
export function getScenario(id: string | null | undefined): Scenario {
  const builtin = findBuiltinScenario(id) ?? COMIC_DRAMA;
  return composeScenario(builtin, { builtinDisplay: true });
}

export { STAGE_CAPABILITIES };
