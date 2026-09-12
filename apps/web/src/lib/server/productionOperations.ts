/**
 * E-06 — canonical RUN operation execution.
 *
 * Persisted operation types come from RUN and use snake_case. The service
 * ports intentionally keep their module-owned camelCase names; this file is
 * the only translation point between those two vocabularies.
 */

import { stat } from "node:fs/promises";
import {
  ArtifactRefSchema,
  GenerationSnapshotSchema,
  type BudgetView,
  type CapabilityProfile,
  type GeneratedMedia,
  type MaterialManifest,
  type OperationRecord,
  type OperationType,
  type ProductionResult,
  type ProductionServices,
  type QualityEvidence,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { ProductionExecutionSnapshot } from "./productionWorkerServices";
import type { PlannedTimeline } from "./productionTimeline";

export interface OperationResult {
  outputs: Record<string, unknown>;
  /** Reconcile remains the owner of enqueueing; this is only a display hint. */
  nextOperations?: OperationType[];
}

export function parseOperationTypeFromKey(operationKey: string): string | null {
  const parts = operationKey.split("::");
  if (parts.length !== 5) return null;
  const value = parts[2]?.trim();
  return value || null;
}

export interface OperationKeyParts {
  runId: string;
  planRevision: number;
  operationType: string;
  targetId: string;
  inputHash: string;
}

export function parseOperationKey(operationKey: string): OperationKeyParts | null {
  const parts = operationKey.split("::");
  if (parts.length !== 5) return null;
  const planRevision = Number(parts[1]);
  if (
    !parts[0] ||
    !parts[2] ||
    !parts[3] ||
    !parts[4] ||
    !Number.isInteger(planRevision) ||
    planRevision < 0
  )
    return null;
  return {
    runId: parts[0],
    planRevision,
    operationType: parts[2],
    targetId: parts[3],
    inputHash: parts[4],
  };
}

const CANONICAL_OPERATION_TYPES: readonly OperationType[] = [
  "prepare_materials",
  "generate_media",
  "assess_quality",
  "repair_media",
  "compose_timeline",
  "deliver_artifact",
];

/** Old rows can still be present after an upgrade. They are read-only aliases
 * and are never emitted by RUN reconciliation. */
const LEGACY_OPERATION_ALIASES = {
  planSkillRunner: "planSkillRunner",
  commitPlan: "commitPlan",
  prepareMaterials: "prepareMaterials",
  compileRequest: "compileRequest",
  submitGeneration: "submitGeneration",
  assessQuality: "assessQuality",
  planRepair: "planRepair",
  renderTimeline: "renderTimeline",
} as const;
type LegacyOperationType = keyof typeof LEGACY_OPERATION_ALIASES;

export function isProductionOperation(
  operationType: string,
): operationType is OperationType | LegacyOperationType {
  return (
    (CANONICAL_OPERATION_TYPES as readonly string[]).includes(operationType) ||
    operationType in LEGACY_OPERATION_ALIASES
  );
}

function snapshotOf(operation: OperationRecord): ProductionExecutionSnapshot {
  const value = (operation as OperationRecord & { snapshot?: unknown }).snapshot;
  return value && typeof value === "object" ? (value as ProductionExecutionSnapshot) : {};
}

function planRefFromParts(parts: OperationKeyParts, snapshot: ProductionExecutionSnapshot) {
  const ref = snapshot.planRef;
  return ref && typeof ref.planId === "string" && Number.isInteger(ref.revision)
    ? ref
    : { planId: parts.runId, revision: parts.planRevision };
}

type ExtendedServices = ProductionServices;

async function handleLegacyService(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
  operationType: LegacyOperationType,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const planRef = planRefFromParts(parts, snapshot);
  if (operationType === "planSkillRunner") {
    const result = await services.planSkillRunner({
      kind: "plan",
      planRef,
      slice: snapshot.slice ?? {
        goal: "",
        shotIds: [],
        groupIds: [],
        anchorIds: [],
        factIds: [],
        contextNotes: "",
      },
      allowedTools: [],
    });
    if (!result.ok) return result;
    return productionOk({ outputs: { patch: result.value.patch, repair: result.value.repair } });
  }
  if (operationType === "commitPlan") {
    const result = await services.commitPlan({
      patch: (snapshot as { patch?: unknown }).patch as Parameters<
        ProductionServices["commitPlan"]
      >[0]["patch"],
      actor: "worker",
    });
    if (!result.ok) return result;
    return productionOk({ outputs: result.value as unknown as Record<string, unknown> });
  }
  if (operationType === "prepareMaterials") {
    const result = await services.prepareMaterials({
      planRef,
      groupId: parts.targetId,
      profile: snapshot.profile ?? null,
    });
    if (!result.ok) return result;
    return productionOk({ outputs: result.value as unknown as Record<string, unknown> });
  }
  if (operationType === "compileRequest") {
    const result = await services.compileRequest({
      planRef,
      groupId: parts.targetId,
      manifest: snapshot.manifest ?? { manifestId: "", materials: [] } as MaterialManifest,
      profile: snapshot.profile ?? {} as CapabilityProfile,
      ...(snapshot.slice ? { slice: snapshot.slice } : {}),
    } as Parameters<ProductionServices["compileRequest"]>[0]);
    if (!result.ok) return result;
    return productionOk({
      outputs: { snapshot: result.value.snapshot },
      nextOperations: ["generate_media"],
    });
  }
  if (operationType === "submitGeneration") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const result = await services.submitGeneration({
      snapshot: generationSnapshot as Parameters<
        ProductionServices["submitGeneration"]
      >[0]["snapshot"],
      profile: snapshot.profile,
    } as Parameters<ProductionServices["submitGeneration"]>[0]);
    if (!result.ok) return result;
    return productionOk({
      outputs: { outcome: result.value.outcome },
      nextOperations: ["assess_quality"],
    });
  }
  if (operationType === "assessQuality") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const media = snapshot.media ?? snapshot.outcome?.media ?? {} as GeneratedMedia;
    const result = await services.assessQuality({
      snapshot: generationSnapshot as Parameters<
        ProductionServices["assessQuality"]
      >[0]["snapshot"],
      media,
      ...(snapshot.plan ? { plan: snapshot.plan } : {}),
    } as Parameters<ProductionServices["assessQuality"]>[0]);
    if (!result.ok) return result;
    return productionOk({ outputs: { evidences: result.value.evidences } });
  }
  if (operationType === "planRepair") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const result = await services.planRepair({
      snapshot: generationSnapshot as Parameters<ProductionServices["planRepair"]>[0]["snapshot"],
      evidences: snapshot.evidences ?? [] as QualityEvidence[],
      attempt: operation.attempt,
      budgetView: snapshot.budgetView ?? {} as BudgetView,
    });
    if (!result.ok) return result;
    return productionOk({
      outputs: { proposal: result.value.proposal },
      nextOperations: ["repair_media"],
    });
  }
  const timeline =
    snapshot.plannedTimeline ??
    ({
      deliverableId: parts.targetId,
      fps: { num: 30, den: 1 },
      totalDurationMs: 1,
      items: [],
      missingSelections: [],
      spec: { widthPx: 0, heightPx: 0, container: "mp4" },
    } as PlannedTimeline);
  const result = await services.renderTimeline({
    planRef,
    timeline: {
      timelineId: timeline.deliverableId,
      revision: parts.planRevision,
      fps: timeline.fps,
      durationMs: timeline.totalDurationMs,
    },
    plannedTimeline: timeline,
    mediaSelections: snapshot.mediaSelections,
    plan: snapshot.plan,
  } as Parameters<ProductionServices["renderTimeline"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { artifact: result.value.artifact } });
}

async function handlePrepareMaterials(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const result = await services.prepareMaterials({
    planRef: planRefFromParts(parts, snapshot),
    groupId: parts.targetId,
    profile: snapshot.profile ?? null,
  });
  if (!result.ok) return result;
  return productionOk({
    outputs:
      result.value.status === "ready"
        ? { status: "ready", manifest: result.value.manifest }
        : { status: "gaps", gaps: result.value.gaps },
  });
}

async function handleGenerateMedia(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const manifest = snapshot.manifest;
  const profile = snapshot.profile;
  if (!manifest || !profile) {
    return productionError(
      "reference_unavailable",
      "generate_media requires the frozen material manifest and capability profile",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const planRef = planRefFromParts(parts, snapshot);
  const compiled = await services.compileRequest({
    planRef,
    groupId: parts.targetId,
    manifest,
    profile,
    ...(snapshot.slice ? { slice: snapshot.slice } : {}),
  } as Parameters<ProductionServices["compileRequest"]>[0]);
  if (!compiled.ok) return compiled;
  const generated = await services.submitGeneration({
    snapshot: compiled.value.snapshot,
    profile,
  } as Parameters<ProductionServices["submitGeneration"]>[0]);
  if (!generated.ok) return generated;

  // Handle both "succeeded" and "generated_with_audio" terminal states
  const outcome = generated.value.outcome;
  const terminalStates = ["succeeded", "generated_with_audio"] as const;
  return productionOk({
    outputs: {
      snapshot: compiled.value.snapshot,
      outcome,
      ...((terminalStates as readonly string[]).includes(outcome.state)
        ? {
            media: (outcome as { media: unknown }).media,
            nativeAudio: outcome.state === "generated_with_audio",
          }
        : {}),
    },
  });
}

async function handleAssessQuality(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
  const parsedSnapshot = GenerationSnapshotSchema.safeParse(generationSnapshot);
  if (!parsedSnapshot.success) {
    return productionError(
      "invalid_input",
      "assess_quality requires a valid frozen generation snapshot",
      {
        recoverable: false,
        details: { issues: parsedSnapshot.error.issues.map((issue) => issue.message) },
      },
    );
  }
  const media = snapshot.media ?? snapshot.candidate ?? snapshot.outcome?.media;
  if (!media) {
    return productionError(
      "reference_unavailable",
      "assess_quality requires the persisted generated media from generate_media",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }

  // When the outcome was generated_with_audio, mark the media with nativeAudio
  // so the quality service performs enhanced native audio quality checks.
  const isNativeAudio = snapshot.nativeAudio === true ||
    (snapshot.outcome?.state === "generated_with_audio");

  const result = await services.assessQuality({
    snapshot: parsedSnapshot.data,
    media: {
      ...(media as Record<string, unknown>),
      ...(isNativeAudio ? { nativeAudio: true } : {}),
    },
    ...(snapshot.plan ? { plan: snapshot.plan } : {}),
  } as Parameters<ProductionServices["assessQuality"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { evidences: result.value.evidences } });
}

async function handleRepairMedia(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
  const parsedSnapshot = GenerationSnapshotSchema.safeParse(generationSnapshot);
  if (!parsedSnapshot.success || !snapshot.evidences || !snapshot.budgetView) {
    return productionError(
      "reference_unavailable",
      "repair_media requires frozen snapshot, quality evidence and budget view",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const result = await services.planRepair({
    snapshot: parsedSnapshot.data,
    evidences: snapshot.evidences,
    attempt: operation.attempt,
    budgetView: snapshot.budgetView,
  });
  if (!result.ok) return result;
  return productionOk({ outputs: { proposal: result.value.proposal } });
}

async function handleComposeTimeline(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  if (!snapshot.plannedTimeline || !snapshot.mediaSelections || !snapshot.plan) {
    return productionError(
      "reference_unavailable",
      "compose_timeline requires frozen timeline, media selections and plan",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const result = await services.renderTimeline({
    planRef: planRefFromParts(parts, snapshot),
    timeline: {
      timelineId: snapshot.plannedTimeline.deliverableId,
      revision: parts.planRevision,
      fps: snapshot.plannedTimeline.fps,
      durationMs: snapshot.plannedTimeline.totalDurationMs,
    },
    plannedTimeline: snapshot.plannedTimeline,
    mediaSelections: snapshot.mediaSelections,
    plan: snapshot.plan,
  } as Parameters<ProductionServices["renderTimeline"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { artifact: result.value.artifact } });
}

async function handleDeliverArtifact(
  operation: OperationRecord,
): Promise<ProductionResult<OperationResult>> {
  const artifact = snapshotOf(operation).artifact;
  const parsed = ArtifactRefSchema.safeParse(artifact);
  if (!parsed.success) {
    return productionError(
      "reference_unavailable",
      "deliver_artifact requires the composed artifact from compose_timeline",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  if (parsed.data.location.kind !== "local_path") {
    return productionError(
      "reference_unavailable",
      "deliver_artifact cannot complete from a remote-only artifact",
      { recoverable: true, details: {} },
    );
  }
  try {
    const file = await stat(parsed.data.location.value);
    if (!file.isFile() || file.size <= 0) throw new Error("artifact file is empty");
  } catch (error) {
    return productionError("reference_unavailable", "composed artifact is not available on disk", {
      recoverable: true,
      details: {
        location: parsed.data.location.value,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
  return productionOk({ outputs: { artifact: parsed.data } });
}

type Handler = (
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
) => Promise<ProductionResult<OperationResult>>;

const HANDLER_MAP: Record<OperationType, Handler> = {
  prepare_materials: handlePrepareMaterials,
  generate_media: handleGenerateMedia as Handler,
  assess_quality: handleAssessQuality as Handler,
  repair_media: handleRepairMedia,
  compose_timeline: handleComposeTimeline as Handler,
  deliver_artifact: (operation) => handleDeliverArtifact(operation),
};

export async function executeProductionOperation(
  operation: OperationRecord,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const parts = parseOperationKey(operation.operationKey);
  if (!parts) {
    return productionError("invalid_input", "Cannot parse operation key", {
      recoverable: false,
      details: { operationKey: operation.operationKey },
    });
  }
  if (!isProductionOperation(parts.operationType)) {
    return productionError(
      "invalid_input",
      `Unknown production operation type: ${parts.operationType}`,
      {
        recoverable: false,
        details: { operationKey: operation.operationKey, operationType: parts.operationType },
      },
    );
  }
  if ((CANONICAL_OPERATION_TYPES as readonly string[]).includes(parts.operationType)) {
    return HANDLER_MAP[parts.operationType as OperationType](operation, parts, services);
  }
  return handleLegacyService(
    operation,
    parts,
    services,
    parts.operationType as LegacyOperationType,
  );
}
