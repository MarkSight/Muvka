import type { MarkArtLandDb } from "@markartland/db";
import type { PlanScenario } from "@markartland/shared";
import { type DomainResult, domainSuccess } from "./dataObjects/contracts";
import { type CreativePlanReadModel, readCreativePlan } from "./dataObjects/creativePlanCommands";

/**
 * D-01 — read-side projection of the versioned creative plan for UI/API
 * consumers. Strictly read-only: every function derives from the persisted
 * plan envelope and never writes.
 */

export interface CreativePlanSummary {
  revision: number;
  scenario: PlanScenario;
  workspaceId: string;
  snapshotRefs: string[];
  counts: {
    facts: number;
    anchors: number;
    scenes: number;
    shots: number;
    groups: number;
    deliverables: number;
  };
  deliverables: Array<{
    id: string;
    kind: string;
    episode: number | null;
    variant: string | null;
    required: boolean;
    requiredShotIds: string[];
  }>;
  /** Deliverables whose required shots are missing from the plan. */
  gaps: Array<{ deliverableId: string; missingShotIds: string[] }>;
}

export function readCreativePlanSummary(
  db: MarkArtLandDb,
  projectId: string,
): DomainResult<CreativePlanSummary> {
  const read: DomainResult<CreativePlanReadModel> = readCreativePlan(db, projectId);
  if (!read.ok) return read;
  const model: CreativePlanReadModel = read.value;
  const plan = model.plan;
  const shotIds = new Set(plan.shots.map((shot) => shot.id));

  const deliverables = plan.deliverables.map((deliverable) => ({
    id: deliverable.id,
    kind: deliverable.kind,
    episode: deliverable.episode ?? null,
    variant: deliverable.variant ?? null,
    required: deliverable.required,
    requiredShotIds: [...deliverable.requiredShotIds],
  }));

  return domainSuccess({
    revision: model.revision,
    scenario: model.scenario,
    workspaceId: model.workspaceId,
    snapshotRefs: model.snapshotRefs,
    counts: {
      facts: plan.facts.length,
      anchors: plan.anchors.length,
      scenes: plan.story.scenes.length,
      shots: plan.shots.length,
      groups: plan.groups.length,
      deliverables: plan.deliverables.length,
    },
    deliverables,
    gaps: deliverables
      .map((deliverable) => ({
        deliverableId: deliverable.id,
        missingShotIds: deliverable.requiredShotIds.filter((id) => !shotIds.has(id)),
      }))
      .filter((gap) => gap.missingShotIds.length > 0),
  });
}
