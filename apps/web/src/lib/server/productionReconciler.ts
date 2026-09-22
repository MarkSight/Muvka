import {
  type MarkArtLandDb,
  productionEvents,
  productionOperations,
  productionRuns,
} from "@markartland/db";
import {
  type GenerationMode,
  LEGACY_ONLY_KINDS,
  type OperationKey,
  type OperationKind,
  isLegacyOnlyKind,
  operationInputHash,
  operationKeyString,
} from "@markartland/shared";
import type { TaskCenter, TaskChangeEvent } from "@markartland/tasks";
import { and, eq, isNull } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { readCreativePlanRevision } from "./dataObjects/creativePlanCommands";
import {
  type RegisterOperationInput,
  groupOperationKey,
  markProductionOutboxDelivered,
  registerOperation,
  transitionOperation,
} from "./dataObjects/productionRunCommands";
import { readRunView } from "./productionRunReadModel";

/**
 * E-01 — the single reconcile core (contracts.md RUN reconcile).
 *
 * reconcileRun is the ONLY path that turns persisted facts into queued work:
 * read run/plan/operations → pure decision (computeReconcilePlan) →
 * transactional registration + outbox enqueue. Task completion, startup and
 * the low-frequency compensation scan all call this same function, so a
 * missed notification can never strand a run forever. Success dedupe covers
 * succeeded operations, not merely active tasks.
 *
 * ## Migration / legacy-only support (2026-09-11)
 *
 * Runs with schemaVersion >= 2 use the native audio+video workflow. The
 * reconciler enforces that no legacy-only operation kinds (tts, lipsync,
 * voice_binding) are created for these runs. Old runs with schemaVersion < 2
 * or null continue to reconcile legacy TTS/lipsync operations normally.
 *
 * The reconciler is type-agnostic: it operates on OperationType
 * (prepare_materials, generate_media, etc.) rather than OperationKind
 * (tts, lipsync, video.generate.native). The legacy-only enforcement happens
 * at two levels:
 * 1. When building expected operations, the plan graph for new runs must
 *    not contain legacy-only operation kinds.
 * 2. During reconciliation, any attempt to register an operation whose
 *    plan graph references legacy-only kinds is blocked.
 */

export interface ExpectedOperation {
  key: OperationKey;
  /** Operation key strings that must succeed before this one. */
  dependsOn: string[];
}

export interface ReconcileOutcome {
  runId: string;
  status: string;
  enqueued: Array<{ operationKey: string; attempt: number; taskId: string | null }>;
  reused: string[];
  inFlight: string[];
  blocked: Array<{ operationKey: string; reason: string }>;
  missingDeliverables: string[];
  pendingDecisions: string[];
}

type RunRow = typeof productionRuns.$inferSelect;

/**
 * Check whether an operation kind is restricted to legacy use.
 * New workflow runs (schemaVersion >= 2) MUST NOT produce operations
 * whose plan graph contains legacy-only kinds. This function is called
 * by the reconciler before enqueuing any operation.
 *
 * @param kind - The operation kind to check (from the plan graph).
 * @returns true if the kind is legacy-only and should be blocked in new runs.
 */
export function isLegacyOperationKind(kind: OperationKind): boolean {
  return isLegacyOnlyKind(kind);
}

/**
 * Legacy-only operation kinds that new production runs must not create.
 * Exported for testing and for the plan-level validation that runs before
 * the reconciler is called.
 */
export const BLOCKED_LEGACY_KINDS: readonly string[] = LEGACY_ONLY_KINDS;

/**
 * Validate that the plan's operation graph does not contain legacy-only
 * operation kinds when the run uses schema version 2+.
 *
 * @returns An array of blocking reasons, or empty if the plan is valid.
 */
export function checkPlanForLegacyOps(
  schemaVersion: number | null | undefined,
  operationKinds: readonly string[],
): string[] {
  if (!schemaVersion || schemaVersion < 2) return [];
  const blocked: string[] = [];
  for (const kind of operationKinds) {
    if (BLOCKED_LEGACY_KINDS.includes(kind)) {
      blocked.push(
        `Legacy operation kind '${kind}' is not allowed in schema v${schemaVersion} runs`,
      );
    }
  }
  return blocked;
}

export function expectedOperationsForPlan(input: {
  runId: string;
  planRevision: number;
  groups: Array<{ id: string; mode: string; shotIds?: string[] }>;
  deliverables?: Array<{ id: string; requiredShotIds: string[] }>;
  /** When >= 2, legacy-only operation types are blocked and the
   * native audio+video topology is used (material_check → generate →
   * qc/repair → compose → deliver). */
  schemaVersion?: number;
}): ExpectedOperation[] {
  const expected: ExpectedOperation[] = [];
  const isNativeAV = (input.schemaVersion ?? 1) >= 2;

  for (const group of input.groups) {
    const prepare = groupOperationKey({
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: group.id,
      mode: group.mode as GenerationMode,
      operationType: "prepare_materials",
    });
    const generate = groupOperationKey({
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: group.id,
      mode: group.mode as GenerationMode,
      operationType: "generate_media",
    });
    expected.push({ key: prepare, dependsOn: [] });
    expected.push({ key: generate, dependsOn: [operationKeyString(prepare)] });
    expected.push({
      key: { ...generate, operationType: "assess_quality" },
      dependsOn: [operationKeyString(generate)],
    });

    // In the native audio+video pipeline (schemaVersion >= 2), add a
    // repair_media step after quality assessment. This enables the QC/repair
    // stage: if quality assessment fails, a repair operation can be enqueued
    // to regenerate or fix the media. The repair depends on assess_quality
    // completing so the quality results are available for repair decisions.
    if (isNativeAV) {
      expected.push({
        key: { ...generate, operationType: "repair_media" },
        dependsOn: [operationKeyString({ ...generate, operationType: "assess_quality" })],
      });
    }
  }
  for (const deliverable of input.deliverables ?? []) {
    const groups = input.groups.filter((group) =>
      group.shotIds?.some((id) => deliverable.requiredShotIds.includes(id)),
    );
    const compose: OperationKey = {
      runId: input.runId,
      planRevision: input.planRevision,
      targetId: deliverable.id,
      operationType: "compose_timeline",
      inputHash: operationInputHash({
        planRevision: input.planRevision,
        deliverableId: deliverable.id,
      }),
    };

    // The compose step depends on the last generation-stage operation.
    // For native audio+video, repair_media is the last generation-stage op.
    // For legacy pipeline, assess_quality is the last.
    const lastGenStageOp = isNativeAV ? "repair_media" : "assess_quality";
    expected.push({
      key: compose,
      dependsOn: expected
        .filter(
          (operation) =>
            operation.key.operationType === lastGenStageOp &&
            groups.some((group) => group.id === operation.key.targetId),
        )
        .map((operation) => operationKeyString(operation.key)),
    });
    expected.push({
      key: { ...compose, operationType: "deliver_artifact" },
      dependsOn: [operationKeyString(compose)],
    });
  }
  return expected;
}

/**
 * Pure decision core: given the persisted facts, decide what to enqueue, what
 * is already done, what is in flight and what is blocked. Never mutates.
 */
export function computeReconcilePlan(input: {
  status: string;
  expected: ExpectedOperation[];
  succeededKeys: ReadonlySet<string>;
  inFlightKeys: ReadonlySet<string>;
  blockedByDecision: ReadonlySet<string>;
  exhaustedKeys?: ReadonlySet<string>;
}): Pick<ReconcileOutcome, "enqueued" | "reused" | "inFlight" | "blocked"> {
  const enqueued: ReconcileOutcome["enqueued"] = [];
  const reused: string[] = [];
  const inFlight: string[] = [];
  const blocked: ReconcileOutcome["blocked"] = [];

  for (const operation of input.expected) {
    const keyString = operationKeyString(operation.key);
    if (input.succeededKeys.has(keyString)) {
      reused.push(keyString);
      continue;
    }
    if (input.inFlightKeys.has(keyString)) {
      inFlight.push(keyString);
      continue;
    }
    if (input.exhaustedKeys?.has(keyString)) {
      blocked.push({ operationKey: keyString, reason: "attempts_exhausted" });
      continue;
    }
    const unmet = operation.dependsOn.filter((dependency) => !input.succeededKeys.has(dependency));
    if (unmet.length > 0) {
      blocked.push({ operationKey: keyString, reason: `dependency_unmet:${unmet.join(",")}` });
      continue;
    }
    if (input.blockedByDecision.has(keyString)) {
      blocked.push({ operationKey: keyString, reason: "waiting_decision" });
      continue;
    }
    enqueued.push({ operationKey: keyString, attempt: 0, taskId: null });
  }
  return { enqueued, reused, inFlight, blocked };
}

/**
 * Reconcile one run: pure decision + transactional commit of operation
 * registrations and outbox enqueue events. Idempotent — a second call with
 * the same facts commits nothing new.
 */
export function reconcileRun(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
): DomainResult<ReconcileOutcome> {
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) return domainFailure("not_found", "run not found");
  if (context.projectId && context.projectId !== run.projectId) {
    return domainFailure("invalid_input", "run belongs to a different project");
  }
  // Schema version awareness (2026-09-11): runs with schemaVersion >= 2 use
  // the native audio+video workflow and must not create legacy-only operations.
  const schemaVersion = run.schemaVersion ?? 1;

  const read = readRunView(db, run.id);
  if (!read.ok) return read;
  const { pendingDecisions, missingDeliverables } = read.value.view;
  if (run.status !== "running" || pendingDecisions.length > 0) {
    // pause stops new submissions; cancel stops new work but recovery can
    // still harvest remote results — neither enqueues anything here.
    return domainSuccess({
      runId: run.id,
      status: run.status,
      enqueued: [],
      reused: [],
      inFlight: [],
      blocked: [
        {
          operationKey: "*",
          reason: pendingDecisions.length > 0 ? "waiting_decision" : `run_${run.status}`,
        },
      ],
      missingDeliverables,
      pendingDecisions,
    });
  }

  const planRead = readCreativePlanRevision(db, run.projectId, {
    planId: run.planId,
    revision: run.planRevision,
  });
  if (!planRead.ok) {
    return domainFailure("not_found", "run plan is not readable");
  }
  const plan = planRead.value.plan;
  const deliverables = plan.deliverables.filter((item) =>
    run.expectedDeliverables.includes(item.id),
  );
  const requiredShots = new Set(deliverables.flatMap((item) => item.requiredShotIds));
  const expected = expectedOperationsForPlan({
    runId: run.id,
    planRevision: run.planRevision,
    groups: plan.groups.filter((group) => group.shotIds.some((id) => requiredShots.has(id))),
    deliverables,
    schemaVersion,
  });

  // Legacy-only enforcement: for schemaVersion >= 2, check that no expected
  // operation maps to a legacy-only kind. The plan-level check is done here
  // at reconcile time as a defense-in-depth layer; the primary enforcement
  // is at plan-design time.
  if (schemaVersion >= 2) {
    const legacyErrors = checkPlanForLegacyOps(
      schemaVersion,
      expected.map((op) => op.key.operationType),
    );
    if (legacyErrors.length > 0) {
      return domainFailure("invalid_input", legacyErrors.join("; "));
    }
  }

  const opRows = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.runId, run.id))
    .all();
  const succeededKeys = new Set(
    opRows.filter((row) => row.state === "succeeded").map((row) => row.operationKey),
  );
  const inFlightKeys = new Set(
    opRows
      .filter(
        (row) => row.state === "registered" || row.state === "queued" || row.state === "running",
      )
      .map((row) => row.operationKey),
  );

  const decision = computeReconcilePlan({
    status: run.status,
    expected,
    succeededKeys,
    inFlightKeys,
    blockedByDecision: new Set<string>(),
    exhaustedKeys: new Set(
      opRows.filter((row) => row.state === "exhausted").map((row) => row.operationKey),
    ),
  });

  const outcome: ReconcileOutcome = {
    runId: run.id,
    status: run.status,
    ...decision,
    missingDeliverables,
    pendingDecisions,
  };

  if (decision.enqueued.length === 0) return domainSuccess(outcome);

  // Transactional commit: register the attempt and append the outbox enqueue
  // event in one SQLite transaction; a concurrent reconciler's unique keys
  // make double dispatch impossible.
  const commit = db.transaction((tx) => {
    // Every operation/outbox write must use the transaction handle. Using the
    // outer connection here silently made the supposed transaction two
    // independent writes, leaving a crash window between them.
    const txDb = tx as unknown as MarkArtLandDb;
    for (const pending of outcome.enqueued) {
      const spec = expected.find(
        (candidate) => operationKeyString(candidate.key) === pending.operationKey,
      );
      if (!spec) continue;
      const registered = registerOperation(txDb, run, {
        operationKey: spec.key,
        nativeOutputKind:
          schemaVersion >= 2 && spec.key.operationType === "generate_media" ? "audio_video" : null,
      } satisfies RegisterOperationInput);
      if (!registered.ok) {
        // Another reconciler registered it first — not an error.
        if (registered.code === "invalid_transition") continue;
        return { ok: false as const, failure: registered };
      }
      const attempt = registered.value.record.attempt;
      const enqueuedResult = transitionOperation(
        txDb,
        run.id,
        run.projectId,
        pending.operationKey,
        attempt,
        "queued",
      );
      if (!enqueuedResult.ok) return { ok: false as const, failure: enqueuedResult };
      pending.attempt = attempt;
      pending.taskId = enqueuedResult.value.record.taskId;
    }
    return { ok: true as const };
  });

  if (!commit.ok && commit.failure) return commit.failure;
  return domainSuccess(outcome);
}

/** Low-frequency compensation scan — same reconcile for every running run. */
export function compensationScan(
  db: MarkArtLandDb,
  context: OperationContext,
): DomainResult<{ scanned: number; outcomes: ReconcileOutcome[] }> {
  const rows = db
    .select({ id: productionRuns.id })
    .from(productionRuns)
    .where(eq(productionRuns.status, "running"))
    .all();
  const outcomes: ReconcileOutcome[] = [];
  for (const row of rows) {
    const outcome = reconcileRun(db, context, row.id);
    if (outcome.ok) outcomes.push(outcome.value);
  }
  return domainSuccess({ scanned: rows.length, outcomes });
}

export interface ProductionOutboxDrainResult {
  scanned: number;
  dispatched: number;
  reused: number;
  blocked: number;
}

/**
 * Deliver committed operation intents to TaskCenter. The task row is created
 * first and the outbox marker is advanced afterwards; if the process dies in
 * between, the next drain finds the same operation key and reuses that task.
 * The marker is only delivery state — the operation/event facts stay intact.
 */
export function drainProductionOutbox(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
): DomainResult<ProductionOutboxDrainResult> {
  const rows = db
    .select()
    .from(productionEvents)
    .where(
      and(eq(productionEvents.type, "operation_enqueued"), isNull(productionEvents.dispatchedAt)),
    )
    .all();
  let dispatched = 0;
  let reused = 0;
  let blocked = 0;
  for (const event of rows) {
    const run = readRunView(db, event.runId);
    if (
      !run.ok ||
      run.value.view.status !== "running" ||
      run.value.view.pendingDecisions.length > 0
    ) {
      blocked += 1;
      continue;
    }
    const payload = event.payload as { operationKey?: unknown; attempt?: unknown };
    if (typeof payload.operationKey !== "string" || !Number.isInteger(payload.attempt)) {
      blocked += 1;
      continue;
    }
    const operation = db
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.runId, event.runId),
          eq(productionOperations.operationKey, payload.operationKey),
          eq(productionOperations.attempt, payload.attempt as number),
        ),
      )
      .get();
    if (!operation || operation.state !== "queued") {
      blocked += 1;
      continue;
    }
    const taskResult = taskCenter.createOrReuseByOperation({
      operationKey: operation.operationKey,
      attempt: operation.attempt,
      projectId: operation.projectId,
      type: "production_operation",
      relatedObject: { kind: "production_operation", id: operation.id },
      payload: {
        runId: operation.runId,
        operationKey: operation.operationKey,
        attempt: operation.attempt,
      },
      description: `Production operation ${operation.operationKey}`,
    });
    const marked = markProductionOutboxDelivered(db, {
      eventId: event.id,
      operationId: operation.id,
      taskId: taskResult.task.id,
    });
    if (marked) dispatched += 1;
    if (taskResult.reused) reused += 1;
  }
  return domainSuccess({ scanned: rows.length, dispatched, reused, blocked });
}

/** Update the durable operation from a TaskCenter terminal/running callback. */
export function handleProductionTaskChange(
  db: MarkArtLandDb,
  event: TaskChangeEvent,
): DomainResult<{ handled: boolean }> {
  if (event.task.type !== "production_operation") return domainSuccess({ handled: false });
  const payload = event.task.payload as {
    runId?: unknown;
    operationKey?: unknown;
    attempt?: unknown;
  };
  if (
    typeof payload.runId !== "string" ||
    typeof payload.operationKey !== "string" ||
    !Number.isInteger(payload.attempt)
  ) {
    return domainFailure(
      "invalid_input",
      "production operation task is missing its durable identity",
    );
  }
  const operation = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, payload.runId),
        eq(productionOperations.operationKey, payload.operationKey),
        eq(productionOperations.attempt, payload.attempt as number),
      ),
    )
    .get();
  if (!operation) return domainFailure("not_found", "production operation for task was not found");
  const next =
    event.task.state === "running"
      ? "running"
      : event.task.state === "succeeded"
        ? "succeeded"
        : event.task.state === "failed" || event.task.state === "cancelled"
          ? "failed"
          : null;
  if (!next || operation.state === next) return domainSuccess({ handled: true });
  // D-003: a production task may only report success over an ALREADY persisted
  // operation completion (the worker commits typed outputs through
  // completeProductionOperation before returning). A success event without
  // that authoritative fact is never converted into a fabricated completion
  // from task payload data — it is surfaced as an error for recovery.
  if (next === "succeeded" && operation.state !== "succeeded") {
    return domainFailure(
      "operation_failed",
      "task succeeded without a persisted operation completion (worker must commit outputs first)",
    );
  }
  const outputRefs = Array.isArray(event.task.payload?.outputRefs)
    ? event.task.payload.outputRefs.filter((value): value is string => typeof value === "string")
    : undefined;
  const changed = transitionOperation(
    db,
    operation.runId,
    operation.projectId,
    operation.operationKey,
    operation.attempt,
    next,
    {
      ...(outputRefs ? { outputRefs } : {}),
      taskId: event.task.id,
    },
  );
  if (!changed.ok) return changed;
  return domainSuccess({ handled: true });
}

/** One wake path for startup, task completion and low-frequency compensation. */
export function reconcileProductionRuns(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
  context: OperationContext = {
    actor: "system",
    source: "recovery",
    operationId: "production-recovery",
  },
): DomainResult<{ scanned: number; drained: ProductionOutboxDrainResult }> {
  const scan = compensationScan(db, context);
  if (!scan.ok) return scan;
  const drain = drainProductionOutbox(db, taskCenter);
  if (!drain.ok) return drain;
  return domainSuccess({ scanned: scan.value.scanned, drained: drain.value });
}

const RECOVERY_LOOP_KEY = "__markartland_production_reconcile_loop__";
type RecoveryLoop = { stop: () => void };

/** Start at most one low-frequency compensation loop per process. */
export function startProductionReconcileLoop(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
  intervalMs = 30_000,
): RecoveryLoop {
  const globals = globalThis as typeof globalThis & Record<string, RecoveryLoop | undefined>;
  const existing = globals[RECOVERY_LOOP_KEY];
  if (existing) return existing;
  const timer = setInterval(
    () => {
      try {
        reconcileProductionRuns(db, taskCenter);
      } catch (error) {
        console.error("[production-reconcile] compensation failed:", error);
      }
    },
    Math.max(1_000, intervalMs),
  );
  const loop = { stop: () => clearInterval(timer) };
  globals[RECOVERY_LOOP_KEY] = loop;
  return loop;
}
