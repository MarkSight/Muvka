import type { ScenarioConfig } from "@markartland/shared";
import type { Scenario } from "./registry";

/** Wire shape of GET /api/scenarios entries. */
export type ScenarioSummaryDto = ScenarioConfig & {
  builtin: boolean;
  overridden: boolean;
  available: boolean;
  /** resolved landing stage (config entry → first stage → novel fallback) */
  entryStage: string;
};

/**
 * Display-name resolution for scenarios: builtin scenarios without an admin
 * override carry i18n keys (localized), overridden/custom ones show the
 * admin-entered plain text. Single owner for the picker, the agent console
 * and the admin section.
 */
type ScenarioLike = Pick<Scenario, "name" | "description" | "nameKey" | "descriptionKey">;

/** Attach i18n keys to a summary when (and only when) the builtin default applies. */
export function summaryDisplay(dto: ScenarioSummaryDto): ScenarioLike {
  const localized = dto.builtin && !dto.overridden;
  return {
    name: dto.name,
    description: dto.description,
    nameKey: localized ? `scenario_${dto.id}` : undefined,
    descriptionKey: localized ? `scenario_${dto.id}_desc` : undefined,
  };
}

export function scenarioDisplayName(
  scenario: ScenarioLike,
  t: Record<string, string | undefined>,
): string {
  return (scenario.nameKey ? t[scenario.nameKey] : undefined) ?? scenario.name;
}

export function scenarioDisplayDescription(
  scenario: ScenarioLike,
  t: Record<string, string | undefined>,
): string {
  return (scenario.descriptionKey ? t[scenario.descriptionKey] : undefined) ?? scenario.description;
}

/**
 * Resolve a localized label for a builtin stageGraph node.
 * Convention: `stageNode_<scenarioId>_<nodeId>` maps to the i18n dictionary.
 * Falls back to the raw config label for custom/overridden scenarios.
 */
export function stageNodeDisplayLabel(
  scenarioId: string,
  nodeId: string,
  rawLabel: string,
  t: Record<string, string | undefined>,
): string {
  const key = `stageNode_${scenarioId}_${nodeId}`;
  return t[key] ?? rawLabel;
}
