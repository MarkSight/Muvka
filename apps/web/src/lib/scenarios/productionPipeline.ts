/**
 * Production pipeline preconditions — as DATA, not skill-only prose.
 *
 * The six production stages each require certain prior work (script body,
 * character bios, worldbuilding, assets). Until now that gating lived only
 * inside the agent-production-planning skill text, so the UI couldn't show it
 * and users hit invisible blockers ("why won't the director plan start?").
 *
 * This is the single source of truth: the UI renders a readiness panel from it,
 * and the skill's prose can be checked against it in a test so the two never
 * drift. Kept free of React/Node imports (mirrors scenarios/registry.ts) so any
 * layer can consume it.
 */

export type PreconditionKey = "scriptContent" | "characterBios" | "worldbuilding" | "assets";

export interface ProductionStageSpec {
  /** Matches the production page tab `kind` and skill stage. */
  id: "shooting_plan" | "asset_list" | "storyboard_table" | "storyboard_panel" | "video_tracks";
  /** i18n dictionary key for the stage label (reuses existing keys). */
  labelKey: string;
  /** What must exist before this stage can run. */
  preconditions: PreconditionKey[];
}

/**
 * Ordered by the skill's six-stage pipeline. Director planning (shooting_plan)
 * needs the script written plus character/world setup; storyboard stages add a
 * hard dependency on generated assets — matching the skill's "阶段4/5/6 只能使用
 * 资产库中已存在的资产".
 */
export const PRODUCTION_PIPELINE: ProductionStageSpec[] = [
  {
    id: "shooting_plan",
    labelKey: "shootingPlan",
    preconditions: ["scriptContent", "characterBios", "worldbuilding"],
  },
  {
    id: "asset_list",
    labelKey: "assetList",
    preconditions: ["scriptContent", "characterBios", "worldbuilding"],
  },
  {
    id: "storyboard_table",
    labelKey: "storyboardTable",
    preconditions: ["scriptContent", "assets"],
  },
  {
    id: "storyboard_panel",
    labelKey: "storyboardPanel",
    preconditions: ["scriptContent", "assets"],
  },
  { id: "video_tracks", labelKey: "videoTracks", preconditions: ["assets"] },
];

/** Whether each tracked precondition is currently satisfied for a project. */
export interface ReadinessState {
  scriptContent: boolean;
  characterBios: boolean;
  worldbuilding: boolean;
  assets: boolean;
}

export interface PreconditionStatus {
  key: PreconditionKey;
  met: boolean;
}

export function stageSpec(stageId: string): ProductionStageSpec | undefined {
  return PRODUCTION_PIPELINE.find((s) => s.id === stageId);
}

/** All preconditions for a stage with their met/unmet status. */
export function evaluateStagePreconditions(
  stageId: string,
  state: ReadinessState,
): PreconditionStatus[] {
  const spec = stageSpec(stageId);
  if (!spec) return [];
  return spec.preconditions.map((key) => ({ key, met: state[key] }));
}

/** Just the unmet preconditions for a stage (empty = ready to run). */
export function unmetPreconditions(stageId: string, state: ReadinessState): PreconditionKey[] {
  return evaluateStagePreconditions(stageId, state)
    .filter((p) => !p.met)
    .map((p) => p.key);
}

/** Shape of the readiness-relevant subset of the /overview counts. */
export interface ReadinessCounts {
  scriptedEpisodes: number;
  characterBios: number;
  worldbuilding: number;
  assets: number;
}

/** Derive readiness booleans from the /overview counts (single mapping point). */
export function readinessFromCounts(counts: ReadinessCounts): ReadinessState {
  return {
    scriptContent: counts.scriptedEpisodes > 0,
    characterBios: counts.characterBios > 0,
    worldbuilding: counts.worldbuilding > 0,
    assets: counts.assets > 0,
  };
}
