import {
  BUILTIN_SCENARIOS,
  DEFAULT_SCENARIO_ID,
  type Scenario,
  composeScenario,
  findBuiltinScenario,
  getScenario,
} from "@/lib/scenarios/registry";
import { type MarkArtLandDb, scenarioConfigs } from "@markartland/db";
import {
  type ScenarioConfig,
  ScenarioConfigSchema,
  findDuplicateStageIds,
  findBrokenCapabilityBindings,
  findBrokenObjectRelations,
  findBrokenNodeReviewGateReferences,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findUnknownObjectIds,
  now,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { isKnownStageId } from "../scenarios/catalog";

/**
 * Scenario resolution — the single owner that merges admin-stored
 * scenario_configs rows over the builtin registry. Lookup order (first hit
 * wins): DB row by projectType → builtin scenario → comic_drama builtin.
 * Resolution never throws and never returns a scenario without stages: a
 * stored row whose composed stages are all gone falls back to comic_drama so
 * an existing project can never strand the user on an empty nav (D4).
 */

export interface ScenarioSummary {
  config: ScenarioConfig;
  /** id matches a code-defined builtin scenario. */
  builtin: boolean;
  /** a DB row shadows the builtin (DELETE resets it to the code default). */
  overridden: boolean;
  /** composed stages non-empty — selectable at the creation entry. */
  available: boolean;
}

function rowToConfig(row: typeof scenarioConfigs.$inferSelect): ScenarioConfig {
  return ScenarioConfigSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    published: row.published,
    entryStageId: row.entryStageId,
    stages: row.stages,
    skills: row.skills,
    rolePrompt: row.rolePrompt,
    objectGraph: row.objectGraph,
    stageGraph: row.stageGraph,
    capabilityBindings: row.capabilityBindings,
    reviewGates: row.reviewGates,
  });
}

/** All scenarios for the admin UI and the creation picker (DB shadows builtin). */
export function listScenarioSummaries(db: MarkArtLandDb): ScenarioSummary[] {
  const rows = db.select().from(scenarioConfigs).all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const summaries: ScenarioSummary[] = [];
  for (const builtin of BUILTIN_SCENARIOS) {
    const row = byId.get(builtin.id);
    byId.delete(builtin.id);
    const config = row ? rowToConfig(row) : builtin;
    summaries.push({
      config,
      builtin: true,
      overridden: !!row,
      available: composeScenario(config).available,
    });
  }
  for (const row of byId.values()) {
    const config = rowToConfig(row);
    summaries.push({
      config,
      builtin: false,
      overridden: false,
      available: composeScenario(config).available,
    });
  }
  return summaries;
}

/**
 * Resolve the scenario an existing project renders with. Publish state is
 * deliberately ignored here — unpublishing a scenario only closes the creation
 * entry, it must never brick projects that already use it (A7).
 */
export function resolveProjectScenario(
  db: MarkArtLandDb,
  projectType: string | null | undefined,
): Scenario {
  const row = projectType
    ? db.select().from(scenarioConfigs).where(eq(scenarioConfigs.id, projectType)).get()
    : undefined;
  const builtin = findBuiltinScenario(projectType);
  const composed = row
    ? composeScenario(rowToConfig(row))
    : builtin
      ? composeScenario(builtin, { builtinDisplay: true })
      : undefined;
  if (composed?.available) return composed;
  // D3 unknown id / D4 empty composition → comic_drama builtin.
  return getScenario(DEFAULT_SCENARIO_ID);
}

/** Creation gate: only published scenarios with at least one stage (D6). */
export function resolveCreatableScenario(db: MarkArtLandDb, projectType: string): Scenario | null {
  const summary = listScenarioSummaries(db).find((s) => s.config.id === projectType);
  if (!summary || !summary.config.published || !summary.available) return null;
  return composeScenario(summary.config, {
    builtinDisplay: summary.builtin && !summary.overridden,
  });
}

export type ScenarioSaveError =
  | "invalid_stages"
  | "duplicate_stages"
  | "invalid_entry_stage"
  | "invalid_objects"
  | "broken_object_relations"
  | "broken_stage_graph"
  | "broken_capability_bindings"
  | "broken_review_gates";

/**
 * Validate + upsert one scenario config (admin write path, D9). Unknown or
 * duplicated stage ids are rejected at this boundary so resolution's drop
 * branch (D5) only ever handles catalog evolution, not bad writes.
 */
export function saveScenarioConfig(
  db: MarkArtLandDb,
  config: ScenarioConfig,
): { error: ScenarioSaveError } | { config: ScenarioConfig } {
  const parsed = ScenarioConfigSchema.parse(config);
  const unknown = parsed.stages.filter((stage) => !isKnownStageId(stage.id));
  if (unknown.length > 0) return { error: "invalid_stages" };
  if (findDuplicateStageIds(parsed.stages).length > 0) return { error: "duplicate_stages" };
  if (parsed.entryStageId && !parsed.stages.some((stage) => stage.id === parsed.entryStageId)) {
    return { error: "invalid_entry_stage" };
  }
  if (findUnknownObjectIds(parsed.objectGraph).length > 0) return { error: "invalid_objects" };
  if (findBrokenObjectRelations(parsed.objectGraph).length > 0) {
    return { error: "broken_object_relations" };
  }
  if (
    findBrokenStageObjectReferences(parsed.objectGraph, parsed.stageGraph).length > 0 ||
    findBrokenStageEdges(parsed.stageGraph).length > 0
  ) {
    return { error: "broken_stage_graph" };
  }
  if (findBrokenCapabilityBindings(parsed.stageGraph, parsed.capabilityBindings).length > 0) {
    return { error: "broken_capability_bindings" };
  }
  if (
    findBrokenReviewGateReferences(parsed.objectGraph, parsed.reviewGates).length > 0 ||
    findBrokenNodeReviewGateReferences(parsed.stageGraph, parsed.reviewGates).length > 0
  ) {
    return { error: "broken_review_gates" };
  }
  const value = {
    id: parsed.id,
    name: parsed.name,
    description: parsed.description,
    icon: parsed.icon,
    published: parsed.published,
    entryStageId: parsed.entryStageId,
    stages: parsed.stages,
    skills: parsed.skills,
    rolePrompt: parsed.rolePrompt,
    objectGraph: parsed.objectGraph,
    stageGraph: parsed.stageGraph,
    capabilityBindings: parsed.capabilityBindings,
    reviewGates: parsed.reviewGates,
    updatedAt: now(),
  };
  db.insert(scenarioConfigs)
    .values(value)
    .onConflictDoUpdate({ target: scenarioConfigs.id, set: value })
    .run();
  return { config: parsed };
}

/**
 * Delete a custom scenario, or reset a builtin by removing its override row.
 * Returns false when there is nothing to delete.
 */
export function deleteScenarioConfig(db: MarkArtLandDb, id: string): boolean {
  const row = db.select().from(scenarioConfigs).where(eq(scenarioConfigs.id, id)).get();
  if (!row) return false;
  db.delete(scenarioConfigs).where(eq(scenarioConfigs.id, id)).run();
  return true;
}
