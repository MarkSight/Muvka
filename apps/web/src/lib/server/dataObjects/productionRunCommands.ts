import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MarkArtLandDb,
  productionBudgetEvents,
  productionEvents,
  productionOperations,
  productionRuns,
} from "@markartland/db";
import {
  ArtifactRefSchema,
  type BudgetEvent,
  type ControlRunInput,
  type GenerationMode,
  type OperationAttemptState,
  type OperationKey,
  type RunEvent,
  type RunEventType,
  type StartProductionRunInput,
  canonicalSnapshotJson,
  operationInputHash,
  operationKeyString,
  resolveOperationIdempotency,
  validateRunCommand,
} from "@markartland/shared";
import { newId, now } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { readCreativePlan } from "./creativePlanCommands";

/**
 * E-01 — production run, operation and event commands (contracts.md RUN).
 *
 * These are the only writers of production_runs/operations/events (ownership:
 * production_runs aggregate). Every mutating command takes an OperationContext
 * and CAS-checks the run revision; all wake-up paths funnel through
 * `reconcileRun` in productionReconciler.ts, never through ad-hoc task creates.
 */

export class ProductionRunInvariantError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`production run invariant violated (${code}): ${detail}`);
    this.name = "ProductionRunInvariantError";
  }
}

type RunRow = typeof productionRuns.$inferSelect;

export function startRequestHash(input: {
  planRef: { planId: string; revision: number };
  deliverableIds: string[];
  executionMode: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        planRef: input.planRef,
        deliverableIds: [...input.deliverableIds].sort(),
        executionMode: input.executionMode,
      }),
    )
    .digest("hex");
}

function rowToEvent(row: typeof productionEvents.$inferSelect): RunEvent {
  const parsed = RunEventSchema_parse(row);
  if (!parsed) {
    throw new ProductionRunInvariantError(
      "event_payload_invalid",
      `event ${row.id} does not match the shared RunEvent schema`,
    );
  }
  return parsed;
}

// Local import indirection so the shared schema stays the single validator.
import { RunEventSchema as RunEventSchemaImport } from "@markartland/shared";
function RunEventSchema_parse(row: typeof productionEvents.$inferSelect): RunEvent | null {
  const candidate = {
    runId: row.runId,
    seq: row.seq,
    type: row.type as RunEventType,
    operationKey: row.operationId ?? null,
    payloadSchemaVersion: row.payloadSchemaVersion,
    payload: row.payload,
    actor: row.actor ?? null,
    requestId: row.requestId ?? null,
    createdAtMs: row.createdAt,
  };
  const result = RunEventSchemaImport.safeParse(candidate);
  return result.success ? result.data : null;
}

// ---------------------------------------------------------------------------
// Event append — monotonic per-run seq + requestId/bodyHash idempotency
// ---------------------------------------------------------------------------

export function appendRunEvent(
  db: MarkArtLandDb | DbTransaction,
  input: {
    runId: string;
    projectId: string;
    type: RunEventType;
    payload?: Record<string, unknown>;
    actor?: string | null;
    operationId?: string | null;
    requestId?: string | null;
    requestHash?: string | null;
  },
): DomainResult<RunEvent> {
  const seqs = db
    .select({ seq: productionEvents.seq })
    .from(productionEvents)
    .where(eq(productionEvents.runId, input.runId))
    .all()
    .map((row) => row.seq);
  const nextSeq = (seqs.length > 0 ? Math.max(...seqs) : 0) + 1;

  const id = newId("pev");
  const createdAt = now();
  try {
    db.insert(productionEvents)
      .values({
        id,
        projectId: input.projectId,
        runId: input.runId,
        seq: nextSeq,
        type: input.type,
        payloadSchemaVersion: 1,
        payload: input.payload ?? {},
        actor: input.actor ?? null,
        operationId: input.operationId ?? null,
        requestId: input.requestId ?? null,
        requestHash: input.requestHash ?? null,
        createdAt,
      })
      .run();
  } catch (error) {
    // Unique violation on (runId, requestId, requestHash) → the same logical
    // request already appended its event; return the persisted one (replay).
    const existing = input.requestId
      ? db
          .select()
          .from(productionEvents)
          .where(
            and(
              eq(productionEvents.runId, input.runId),
              eq(productionEvents.requestId, input.requestId),
            ),
          )
          .get()
      : undefined;
    if (existing) {
      if ((existing.requestHash ?? null) !== (input.requestHash ?? null)) {
        throw new ProductionRunInvariantError(
          "event_request_conflict",
          `request ${input.requestId} was already used with a different event body`,
        );
      }
      return domainSuccess(rowToEvent(existing), [], { reused: true });
    }
    throw error;
  }
  const row = db.select().from(productionEvents).where(eq(productionEvents.id, id)).get();
  if (!row) throw new ProductionRunInvariantError("event_missing", "event vanished after insert");
  return domainSuccess(rowToEvent(row));
}

// ---------------------------------------------------------------------------
// startProductionRun
// ---------------------------------------------------------------------------

export function startProductionRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<{ run: RunRow; reused?: boolean }> {
  const parsed = validateRunCommand("start", input);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "invalid startProductionRun command", {
      retryable: false,
      details: parsed.details,
    });
  }
  const command: StartProductionRunInput = parsed.value;
  if (context.projectId && context.projectId !== command.projectId) {
    return domainFailure("invalid_input", "context projectId does not match the command", {
      retryable: false,
    });
  }

  const requestHash = startRequestHash(command);
  const existing = db
    .select()
    .from(productionRuns)
    .where(
      and(
        eq(productionRuns.projectId, command.projectId),
        eq(productionRuns.requestId, command.requestId),
        eq(productionRuns.requestHash, requestHash),
      ),
    )
    .get();
  if (existing) {
    return domainSuccess({ run: existing }, [], { reused: true });
  }

  const sameRequestDifferentContent = db
    .select()
    .from(productionRuns)
    .where(
      and(
        eq(productionRuns.projectId, command.projectId),
        eq(productionRuns.requestId, command.requestId),
      ),
    )
    .all();
  if (sameRequestDifferentContent.length > 0) {
    return domainFailure(
      "version_conflict",
      "same requestId was already started with different plan/deliverables",
      { retryable: false, details: { requestId: command.requestId } },
    );
  }

  const id = newId("run");
  const at = now();
  // The scenario is a fact of the plan, never a string guess from ids.
  const planRead = readCreativePlan(db, command.projectId);
  if (!planRead.ok) {
    throw new ProductionRunInvariantError(
      "plan_missing",
      `plan ${command.planRef.planId} for project ${command.projectId} is not readable`,
    );
  }
  if (planRead.value.plan.planId !== command.planRef.planId) {
    throw new ProductionRunInvariantError(
      "plan_mismatch",
      `run references plan ${command.planRef.planId} but project holds ${planRead.value.plan.planId}`,
    );
  }
  if (planRead.value.plan.revision !== command.planRef.revision) {
    return domainFailure("version_conflict", "plan revision changed before the run started", {
      retryable: false,
      details: { currentRevision: planRead.value.plan.revision },
    });
  }
  const deliverableIds = new Set(planRead.value.plan.deliverables.map((item) => item.id));
  if (command.deliverableIds.some((id) => !deliverableIds.has(id))) {
    return domainFailure("invalid_input", "requested deliverable does not belong to the plan", {
      retryable: false,
    });
  }
  const inserted = db
    .insert(productionRuns)
    .values({
      id,
      projectId: command.projectId,
      scenario: planRead.value.scenario,
      planId: command.planRef.planId,
      planRevision: command.planRef.revision,
      status: "running",
      executionMode: command.executionMode,
      expectedDeliverables: command.deliverableIds,
      requestId: command.requestId,
      requestHash,
      revision: 0,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  void inserted;

  const run = db.select().from(productionRuns).where(eq(productionRuns.id, id)).get();
  if (!run) throw new ProductionRunInvariantError("run_missing", "run vanished after insert");
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type: "run_started",
    actor: command.actor,
    payload: { planRef: command.planRef, deliverableIds: command.deliverableIds },
  });
  return domainSuccess({ run });
}

// ---------------------------------------------------------------------------
// controlRun — CAS on the run revision
// ---------------------------------------------------------------------------

export function controlRun(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: unknown,
): DomainResult<{ run: RunRow }> {
  const parsed = validateRunCommand("control", input);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "invalid controlRun command", {
      retryable: false,
      details: parsed.details,
    });
  }
  const command: ControlRunInput = parsed.value;
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, command.runId)).get();
  if (!run) return domainFailure("not_found", "run not found");
  if (context.projectId && context.projectId !== run.projectId) {
    return domainFailure("not_found", "run not found");
  }
  if (run.status === "completed" || run.status === "cancelled") {
    if (run.status === "cancelled" && command.action === "cancel")
      return domainSuccess({ run }, [], { reused: true });
    return domainFailure("invalid_transition", "terminal run cannot be resumed or changed");
  }
  if (context.expectedVersion !== undefined && context.expectedVersion !== run.revision) {
    return domainFailure("version_conflict", "run changed after it was loaded", {
      retryable: true,
      details: { currentRevision: run.revision },
    });
  }

  const nextStatus =
    command.action === "pause" ? "paused" : command.action === "resume" ? "running" : "cancelled";
  const controlIntent = {
    action: command.action,
    reason: command.reason,
    actor: command.actor,
    atMs: now(),
  };
  const updated = db
    .update(productionRuns)
    .set({
      status: nextStatus,
      controlIntent,
      revision: run.revision + 1,
      updatedAt: now(),
    })
    .where(and(eq(productionRuns.id, run.id), eq(productionRuns.revision, run.revision)))
    .run();
  if (updated.changes === 0) {
    return domainFailure("version_conflict", "run revision moved during control", {
      retryable: true,
    });
  }
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type:
      command.action === "pause"
        ? "run_paused"
        : command.action === "resume"
          ? "run_resumed"
          : "run_cancelled",
    actor: command.actor,
    payload: { reason: command.reason ?? null },
  });
  const next = db.select().from(productionRuns).where(eq(productionRuns.id, run.id)).get();
  return next
    ? domainSuccess({ run: next })
    : domainFailure("operation_failed", "run disappeared after control");
}

// ---------------------------------------------------------------------------
// Operations — stable key + per-attempt rows
// ---------------------------------------------------------------------------

/** Stop scheduling before TaskCenter cancellation observers can wake recovery. */
export function cancelProjectProductionRuns(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): void {
  for (const run of db
    .select()
    .from(productionRuns)
    .where(eq(productionRuns.projectId, projectId))
    .all()) {
    if (run.status === "completed" || run.status === "cancelled") continue;
    const result = controlRun(
      db,
      { projectId, actor: "system", source: "recovery", operationId: `trash-${run.id}` },
      {
        runId: run.id,
        action: "cancel",
        actor: "system",
        reason: "project_deleted",
      },
    );
    if (!result.ok) throw new Error(result.message);
  }
}

/** Called only by the authorized project purge transaction. */
export function purgeProjectProductionRuns(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): void {
  db.delete(productionBudgetEvents).where(eq(productionBudgetEvents.projectId, projectId)).run();
  db.delete(productionEvents).where(eq(productionEvents.projectId, projectId)).run();
  db.delete(productionOperations).where(eq(productionOperations.projectId, projectId)).run();
  db.delete(productionRuns).where(eq(productionRuns.projectId, projectId)).run();
}

export interface RegisterOperationInput {
  operationKey: OperationKey;
  taskId?: string | null;
  snapshotRef?: string | null;
  /**
   * When set, marks this operation as producing native combined audio+video
   * output. Value: "audio_video" for H3/Seedance native output.
   * NULL for legacy operations producing separate video and audio tracks.
   */
  nativeOutputKind?: string | null;
}

export function registerOperation(
  db: MarkArtLandDb,
  run: RunRow,
  input: RegisterOperationInput,
): DomainResult<{ record: typeof productionOperations.$inferSelect; reused?: boolean }> {
  const keyString = operationKeyString(input.operationKey);
  const existing = db
    .select()
    .from(productionOperations)
    .where(
      and(eq(productionOperations.runId, run.id), eq(productionOperations.operationKey, keyString)),
    )
    .all()
    .sort((a, b) => b.attempt - a.attempt)[0];

  if (existing?.state === "exhausted") {
    return domainFailure(
      "invalid_transition",
      "operation attempts exhausted; explicit repair authorization is required",
      { retryable: false },
    );
  }
  const decision = resolveOperationIdempotency({
    incoming: input.operationKey,
    existing: existing
      ? {
          operationKey: existing.operationKey,
          attempt: existing.attempt,
          state: existing.state as OperationAttemptState,
          inputHash: existing.inputHash,
          taskId: existing.taskId,
          remoteHandle: existing.remoteHandle,
          outputRefs: existing.outputRefs,
          updatedAtMs: existing.updatedAt,
        }
      : null,
  });

  if (decision.action === "conflict") {
    return domainFailure(
      decision.reason === "in_flight" ? "invalid_transition" : "invalid_input",
      decision.reason === "in_flight"
        ? "operation attempt is still in flight"
        : "operation key already used with different input",
      { retryable: decision.reason === "in_flight", details: { operationKey: keyString } },
    );
  }
  if (decision.action === "reuse") {
    if (!existing) {
      throw new ProductionRunInvariantError(
        "operation_missing",
        "reuse decision without an existing record",
      );
    }
    return domainSuccess({ record: existing }, [], { reused: true });
  }

  const attempt = (existing?.attempt ?? 0) + 1;
  const id = newId("pop");
  db.insert(productionOperations)
    .values({
      id,
      projectId: run.projectId,
      runId: run.id,
      operationKey: keyString,
      attempt,
      inputHash: input.operationKey.inputHash,
      state: "registered",
      taskId: input.taskId ?? null,
      snapshotRef: input.snapshotRef ?? null,
      outputRefs: [],
      nativeOutputKind: input.nativeOutputKind ?? null,
      updatedAt: now(),
    })
    .run();
  const record = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.id, id))
    .get();
  if (!record) {
    throw new ProductionRunInvariantError("operation_missing", "operation vanished after insert");
  }
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type: "operation_registered",
    operationId: keyString,
    payload: { operationKey: keyString, attempt },
  });
  return domainSuccess({ record });
}

export function transitionOperation(
  db: MarkArtLandDb,
  runId: string,
  projectId: string,
  operationKey: string,
  attempt: number,
  next: "queued" | "running" | "succeeded" | "failed" | "exhausted",
  options: {
    outputRefs?: string[];
    taskId?: string | null;
    outputs?: Record<string, unknown>;
  } = {},
): DomainResult<{ record: typeof productionOperations.$inferSelect }> {
  const existing = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.projectId, projectId),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .get();
  if (!existing) return domainFailure("not_found", "operation attempt not found");
  if (existing.state === next) {
    if (
      options.outputRefs &&
      JSON.stringify(options.outputRefs) !== JSON.stringify(existing.outputRefs)
    ) {
      return domainFailure(
        "version_conflict",
        "operation completion already has different outputs",
      );
    }
    return domainSuccess({ record: existing }, [], { reused: true });
  }
  if (["succeeded", "failed", "exhausted"].includes(existing.state)) {
    return domainFailure("invalid_transition", "terminal operation attempt cannot be changed");
  }
  const updated = db
    .update(productionOperations)
    .set({
      state: next,
      updatedAt: now(),
      ...(options.outputRefs ? { outputRefs: options.outputRefs } : {}),
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    })
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.projectId, projectId),
        eq(productionOperations.state, existing.state),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .run();
  if (updated.changes === 0) return domainFailure("not_found", "operation attempt not found");

  const record = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .get();
  if (!record) return domainFailure("not_found", "operation attempt not found");

  const eventType: RunEventType | null =
    next === "queued"
      ? "operation_enqueued"
      : next === "succeeded"
        ? "operation_succeeded"
        : next === "failed"
          ? "operation_failed"
          : null;
  if (eventType) {
    appendRunEvent(db, {
      runId,
      projectId,
      type: eventType,
      operationId: operationKey,
      payload: {
        operationKey,
        attempt,
        outputRefs: options.outputRefs ?? record.outputRefs,
        ...(options.outputs ? { outputs: options.outputs } : {}),
      },
    });
  }
  return domainSuccess({ record });
}

/** Read only the latest successful attempt's durable service output. */
export function getProductionOperationOutputs(
  db: MarkArtLandDb,
  runId: string,
  operationKey: string,
): Record<string, unknown> | null {
  const rows = db
    .select()
    .from(productionEvents)
    .where(
      and(
        eq(productionEvents.runId, runId),
        eq(productionEvents.operationId, operationKey),
        eq(productionEvents.type, "operation_succeeded"),
      ),
    )
    .all();
  const event = rows.sort((a, b) => b.seq - a.seq)[0];
  const outputs = event?.payload.outputs;
  return outputs && typeof outputs === "object" && !Array.isArray(outputs)
    ? (outputs as Record<string, unknown>)
    : null;
}

export function saveProductionOperationSnapshot(
  db: MarkArtLandDb,
  context: OperationContext,
  input: { operationKey: string; attempt: number; snapshot: Record<string, unknown> },
): DomainResult<{ snapshotRef: string }> {
  const projectId = context.projectId;
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const snapshotRef = canonicalSnapshotJson(input.snapshot);
  return db.transaction((tx) => {
    const current = tx
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.projectId, projectId),
          eq(productionOperations.operationKey, input.operationKey),
          eq(productionOperations.attempt, input.attempt),
        ),
      )
      .get();
    if (!current) return domainFailure("not_found", "operation attempt not found");
    if (current.snapshotRef)
      return current.snapshotRef === snapshotRef
        ? domainSuccess({ snapshotRef }, [], { reused: true })
        : domainFailure("version_conflict", "operation snapshot is immutable");
    if (["succeeded", "failed", "exhausted"].includes(current.state))
      return domainFailure("invalid_transition", "terminal operation has no writable snapshot");
    tx.update(productionOperations)
      .set({ snapshotRef, updatedAt: now() })
      .where(eq(productionOperations.id, current.id))
      .run();
    return domainSuccess({ snapshotRef });
  });
}

/** Commit outputs and completion facts atomically before TaskCenter success. */
export function completeProductionOperation(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    operationKey: string;
    attempt: number;
    outputs: Record<string, unknown>;
    outputRefs?: string[];
  },
): DomainResult<{ completed: boolean }> {
  const projectId = context.projectId;
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return db.transaction((tx) => {
    const txDb = tx as unknown as MarkArtLandDb;
    const op = tx
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.projectId, projectId),
          eq(productionOperations.operationKey, input.operationKey),
          eq(productionOperations.attempt, input.attempt),
        ),
      )
      .get();
    if (!op) return domainFailure("not_found", "operation attempt not found");
    if (op.state === "succeeded") {
      const prior = getProductionOperationOutputs(txDb, op.runId, op.operationKey);
      return prior && canonicalSnapshotJson(prior) === canonicalSnapshotJson(input.outputs)
        ? domainSuccess({ completed: true }, [], { reused: true })
        : domainFailure("version_conflict", "operation outputs conflict with persisted completion");
    }
    const run = tx.select().from(productionRuns).where(eq(productionRuns.id, op.runId)).get();
    if (!run) return domainFailure("not_found", "run not found");
    const parts = op.operationKey.split("::");
    const deliverableId = parts[3];
    const artifact =
      parts[2] === "deliver_artifact" ? ArtifactRefSchema.safeParse(input.outputs.artifact) : null;
    if (
      artifact &&
      (!artifact.success ||
        !deliverableId ||
        !run.expectedDeliverables.includes(deliverableId) ||
        artifact.data.planRevision !== run.planRevision)
    )
      return domainFailure(
        "invalid_input",
        "delivery must contain an artifact for this run revision",
      );
    const changed = transitionOperation(
      txDb,
      op.runId,
      projectId,
      op.operationKey,
      op.attempt,
      "succeeded",
      { outputs: input.outputs, outputRefs: input.outputRefs },
    );
    if (!changed.ok) return changed;
    // Late results remain candidates; cancellation never becomes completion.
    if (artifact?.success && run.status !== "cancelled") {
      appendRunEvent(txDb, {
        runId: run.id,
        projectId,
        type: "deliverable_completed",
        operationId: op.operationKey,
        payload: { deliverableId, artifact: artifact.data },
        actor: context.actor,
      });
      const completed = new Set(
        tx
          .select()
          .from(productionEvents)
          .where(
            and(
              eq(productionEvents.runId, run.id),
              eq(productionEvents.type, "deliverable_completed"),
            ),
          )
          .all()
          .map((event) => event.payload.deliverableId),
      );
      if (
        run.expectedDeliverables.length > 0 &&
        run.expectedDeliverables.every((id) => completed.has(id))
      ) {
        tx.update(productionRuns)
          .set({ status: "completed", revision: run.revision + 1, updatedAt: now() })
          .where(eq(productionRuns.id, run.id))
          .run();
        appendRunEvent(txDb, {
          runId: run.id,
          projectId,
          type: "run_completed",
          actor: context.actor,
          payload: { deliverableIds: run.expectedDeliverables },
        });
      }
    }
    return domainSuccess({ completed: true });
  });
}

/** Budget table writer. Kept beside run/event writers so ownershipPolicy has
 * one command boundary for the whole production aggregate. Validation and
 * cap decisions remain in productionBudget.ts; this function only persists
 * the already-decided immutable voucher. */
export function appendProductionBudgetEvent(
  db: MarkArtLandDb | DbTransaction,
  input: {
    projectId: string;
    event: BudgetEvent;
  },
): boolean {
  const result = db
    .insert(
      // Imported lazily at module initialization to keep the command owner
      // explicit without exposing a second budget repository.
      productionBudgetEvents,
    )
    .values({
      id: newId("pbe"),
      projectId: input.projectId,
      runId: input.event.runId,
      operationKey: input.event.operationKey,
      attempt: input.event.attempt,
      type: input.event.type,
      currency: input.event.currency,
      amountMinor: input.event.amount === "unknown" ? null : input.event.amount,
      amountUnknown: input.event.amount === "unknown",
      quoteVersion: input.event.quoteVersion,
      sourceId: input.event.sourceId,
      eventKey: input.event.eventKey,
      reversalOf: input.event.reversalOf,
      createdAt: input.event.createdAtMs,
    })
    .onConflictDoNothing({ target: productionBudgetEvents.eventKey })
    .run();
  return result.changes === 1;
}

/** Atomically associate an outbox intent with its TaskCenter row. */
export function markProductionOutboxDelivered(
  db: MarkArtLandDb,
  input: { eventId: string; operationId: string; taskId: string },
): boolean {
  const changed = db.transaction((tx) => {
    const txDb = tx as unknown as MarkArtLandDb;
    const operation = txDb
      .update(productionOperations)
      .set({ taskId: input.taskId, updatedAt: now() })
      .where(
        and(
          eq(productionOperations.id, input.operationId),
          eq(productionOperations.state, "queued"),
        ),
      )
      .run();
    txDb
      .update(productionEvents)
      .set({ dispatchedAt: now() })
      .where(and(eq(productionEvents.id, input.eventId), isNull(productionEvents.dispatchedAt)))
      .run();
    return operation.changes === 1;
  });
  return changed;
}

/**
 * D-006: persist the remote provider receipt the moment a submit is accepted,
 * while the operation is still in flight. A retry that finds a receipt must
 * NOT re-submit the paid job — it resumes/reconciles through the receipt
 * (videoRemoteRecovery) or fails typed until an operator acts.
 */
export function recordProductionOperationReceipt(
  db: MarkArtLandDb,
  input: {
    runId: string;
    projectId: string;
    operationKey: string;
    attempt: number;
    remoteHandle: string;
  },
): boolean {
  const changed = db
    .update(productionOperations)
    .set({ remoteHandle: input.remoteHandle, updatedAt: now() })
    .where(
      and(
        eq(productionOperations.runId, input.runId),
        eq(productionOperations.projectId, input.projectId),
        eq(productionOperations.operationKey, input.operationKey),
        eq(productionOperations.attempt, input.attempt),
      ),
    )
    .run();
  return changed.changes === 1;
}

/** Build the stable operation key for one generation group of a plan. */
export function groupOperationKey(input: {
  runId: string;
  planRevision: number;
  groupId: string;
  mode: GenerationMode;
  operationType: "generate_media" | "prepare_materials";
  materialHash?: string;
}): OperationKey {
  return {
    runId: input.runId,
    planRevision: input.planRevision,
    targetId: input.groupId,
    operationType: input.operationType,
    inputHash:
      input.operationType === "prepare_materials"
        ? operationInputHash({ planRevision: input.planRevision })
        : operationInputHash({
            planRevision: input.planRevision,
            mode: input.mode,
            materialHash: input.materialHash ?? null,
          }),
  };
}

export { productionEvents, productionOperations, productionRuns };
