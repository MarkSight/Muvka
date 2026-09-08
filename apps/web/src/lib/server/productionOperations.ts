/**
 * E-06 — Production operation execution.
 *
 * Routes each production operation type to its correct service port.
 * This is the final wiring layer that connects `production_operation`
 * tasks to the real C/D/F/B/E/G/H service implementations.
 *
 * Every operation binds the frozen snapshot, not current live state:
 * callers MUST attach the snapshot to the operation record before
 * calling executeProductionOperation (workers.ts does this from the
 * operation DB row's snapshotRef).
 */

import {
  type OperationRecord,
  PRODUCTION_SERVICE_KEYS,
  type ProductionResult,
  type ProductionServiceKey,
  type ProductionServices,
  productionError,
  productionOk,
} from "@markartland/shared";

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface OperationResult {
  /** Outputs produced by this operation (service-specific shape). */
  outputs: Record<string, unknown>;
  /**
   * Optional follow-up operation type strings the production run
   * coordinator should enqueue after this one succeeds.
   */
  nextOperations?: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract the operation type string from an operation key.
 * The canonical key format is: runId::planRevision::operationType::targetId::inputHash
 */
export function parseOperationTypeFromKey(operationKey: string): string | null {
  const parts = operationKey.split("::");
  return parts.length >= 3 ? (parts[2] ?? null) : null;
}

/**
 * Parse an operation key into its components.
 */
export interface OperationKeyParts {
  runId: string;
  planRevision: number;
  operationType: string;
  targetId: string;
  inputHash: string;
}

export function parseOperationKey(operationKey: string): OperationKeyParts | null {
  const parts = operationKey.split("::");
  if (parts.length < 5) return null;
  return {
    runId: parts[0] ?? "",
    planRevision: Number(parts[1] ?? 0),
    operationType: parts[2] ?? "",
    targetId: parts[3] ?? "",
    inputHash: parts[4] ?? "",
  };
}

/**
 * Check whether a raw operation type string is a known ProductionServiceKey.
 */
export function isProductionOperation(
  operationType: string,
): operationType is ProductionServiceKey {
  return (PRODUCTION_SERVICE_KEYS as readonly string[]).includes(operationType);
}

/**
 * Build a planRef from operation key parts.
 */
function planRefFromParts(parts: OperationKeyParts): { planId: string; revision: number } {
  return { planId: parts.runId, revision: parts.planRevision };
}

// ---------------------------------------------------------------------------
// Handler implementations
// ---------------------------------------------------------------------------

async function handlePlanSkillRunner(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const slice = (snapshot?.slice ?? {}) as {
    goal?: string;
    shotIds?: string[];
    groupIds?: string[];
    anchorIds?: string[];
    factIds?: string[];
    contextNotes?: string;
  };

  const result = await services.planSkillRunner({
    kind: "plan",
    planRef: planRefFromParts(_parts),
    slice: {
      goal: slice.goal ?? "",
      shotIds: slice.shotIds ?? [],
      groupIds: slice.groupIds ?? [],
      anchorIds: slice.anchorIds ?? [],
      factIds: slice.factIds ?? [],
      contextNotes: slice.contextNotes ?? "",
    },
    allowedTools: (snapshot?.allowedTools as readonly string[]) ?? [],
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      patch: result.value.patch,
      repair: result.value.repair,
    } as Record<string, unknown>,
    nextOperations: result.value.patch ? ["commitPlan"] : undefined,
  });
}

async function handleCommitPlan(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const patch = (snapshot?.patch ?? {}) as Record<string, unknown>;

  const result = await services.commitPlan({
    patch: patch as Parameters<typeof services.commitPlan>[0]["patch"],
    actor: (snapshot?.actor as string) ?? "worker",
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      planId: result.value.planId,
      revision: result.value.revision,
      invalidated: result.value.invalidated,
    } as Record<string, unknown>,
  });
}

async function handlePrepareMaterials(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const profile = (snapshot?.profile ?? null) as Record<string, unknown> | null;

  const result = await services.prepareMaterials({
    planRef: planRefFromParts(_parts),
    groupId: _parts.targetId,
    profile: profile as Parameters<typeof services.prepareMaterials>[0]["profile"],
  });

  if (!result.ok) return result;
  if (result.value.status === "gaps") {
    return productionOk({
      outputs: { status: "gaps", gaps: result.value.gaps } as Record<string, unknown>,
      nextOperations: undefined,
    });
  }
  return productionOk({
    outputs: {
      status: "ready",
      manifest: result.value.manifest,
    } as Record<string, unknown>,
    nextOperations: ["compileRequest"],
  });
}

async function handleCompileRequest(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const manifest = (snapshot?.manifest ?? {}) as Record<string, unknown>;
  const profile = (snapshot?.profile ?? {}) as Record<string, unknown>;

  const result = await services.compileRequest({
    planRef: planRefFromParts(_parts),
    groupId: _parts.targetId,
    manifest: manifest as Parameters<typeof services.compileRequest>[0]["manifest"],
    profile: profile as Parameters<typeof services.compileRequest>[0]["profile"],
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      snapshot: result.value.snapshot,
    } as Record<string, unknown>,
    nextOperations: ["submitGeneration"],
  });
}

async function handleSubmitGeneration(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const generationSnapshot = (snapshot?.generationSnapshot ?? snapshot) as Record<string, unknown>;

  const result = await services.submitGeneration({
    snapshot: generationSnapshot as Parameters<typeof services.submitGeneration>[0]["snapshot"],
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      outcome: result.value.outcome,
    } as Record<string, unknown>,
    nextOperations: ["assessQuality"],
  });
}

async function handleAssessQuality(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const generationSnapshot = (snapshot?.generationSnapshot ?? snapshot) as Record<string, unknown>;
  const media = (snapshot?.media ?? {}) as Record<string, unknown>;

  const result = await services.assessQuality({
    snapshot: generationSnapshot as Parameters<typeof services.assessQuality>[0]["snapshot"],
    media: media as Parameters<typeof services.assessQuality>[0]["media"],
  });

  if (!result.ok) return result;
  const evidences = result.value.evidences ?? [];
  return productionOk({
    outputs: {
      evidences,
    } as Record<string, unknown>,
    nextOperations: evidences.some((e) => e.verdict !== "pass") ? ["planRepair"] : undefined,
  });
}

async function handlePlanRepair(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const generationSnapshot = (snapshot?.generationSnapshot ?? snapshot) as Record<string, unknown>;
  const evidences = (snapshot?.evidences ?? []) as Array<Record<string, unknown>>;
  const budgetView = (snapshot?.budgetView ?? {}) as Record<string, unknown>;

  const result = await services.planRepair({
    snapshot: generationSnapshot as Parameters<typeof services.planRepair>[0]["snapshot"],
    evidences: evidences as Parameters<typeof services.planRepair>[0]["evidences"],
    attempt: operation.attempt,
    budgetView: budgetView as Parameters<typeof services.planRepair>[0]["budgetView"],
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      proposal: result.value.proposal,
    } as Record<string, unknown>,
    nextOperations: ["planSkillRunner"],
  });
}

async function handleRenderTimeline(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = (operation as Record<string, unknown>).snapshot as
    | Record<string, unknown>
    | undefined;
  const timeline = (snapshot?.timeline ?? {}) as {
    timelineId?: string;
    revision?: number;
    fps?: { num?: number; den?: number };
    durationMs?: number;
  };

  const result = await services.renderTimeline({
    planRef: planRefFromParts(_parts),
    timeline: {
      timelineId: timeline.timelineId ?? _parts.targetId,
      revision: timeline.revision ?? _parts.planRevision,
      fps: {
        num: timeline.fps?.num ?? 30,
        den: timeline.fps?.den ?? 1,
      },
      durationMs: timeline.durationMs ?? 0,
    },
  });

  if (!result.ok) return result;
  return productionOk({
    outputs: {
      artifact: result.value.artifact,
    } as Record<string, unknown>,
  });
}

// ---------------------------------------------------------------------------
// Dispatch map
// ---------------------------------------------------------------------------

type Handler = (
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
) => Promise<ProductionResult<OperationResult>>;

const HANDLER_MAP: Record<string, Handler> = {
  planSkillRunner: handlePlanSkillRunner,
  commitPlan: handleCommitPlan,
  prepareMaterials: handlePrepareMaterials,
  compileRequest: handleCompileRequest,
  submitGeneration: handleSubmitGeneration,
  assessQuality: handleAssessQuality,
  planRepair: handlePlanRepair,
  renderTimeline: handleRenderTimeline,
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Execute a production operation by routing to the correct service port.
 *
 * The operation type is extracted from the operation key string (format:
 * `runId::planRevision::operationType::targetId::inputHash`).
 *
 * Each handler extracts the frozen snapshot data from the operation record
 * (callers in workers.ts attach it from the DB row's `snapshotRef`).
 *
 * @param operation - Operation record with optional `snapshot` attached
 * @param services  - Wired production services bag
 * @returns OperationResult on success, ProductionResult error otherwise
 */
export async function executeProductionOperation(
  operation: OperationRecord,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const operationType = parseOperationTypeFromKey(operation.operationKey);
  if (!operationType) {
    return productionError("invalid_input", "Cannot parse operation type from operation key", {
      recoverable: false,
      details: { operationKey: operation.operationKey },
    });
  }

  if (!isProductionOperation(operationType)) {
    return productionError("invalid_input", `Unknown production operation type: ${operationType}`, {
      recoverable: false,
      details: { operationKey: operation.operationKey, operationType },
    });
  }

  const parts = parseOperationKey(operation.operationKey);
  if (!parts) {
    return productionError("invalid_input", "Cannot parse operation key", {
      recoverable: false,
      details: { operationKey: operation.operationKey },
    });
  }

  const handler = HANDLER_MAP[operationType];
  if (!handler) {
    return productionError(
      "invalid_input",
      `No handler registered for operation type: ${operationType}`,
      {
        recoverable: false,
        details: { operationKey: operation.operationKey, operationType },
      },
    );
  }

  return handler(operation, parts, services);
}
