import { z } from "zod";
import {
  NonNegativeIntSchema,
  PlanIdSchema,
  PlanPatchSchema,
  PlanScenarioSchema,
  PositiveIntSchema,
  type ProductionResult,
  productionError,
  productionOk,
} from "./creativePlan.js";
import { canonicalSnapshotJson, defaultStableHash } from "./productionMedia.js";

/**
 * RUN — the production run, operation, decision and budget contracts shared
 * by E (commands/coordination), I (HTTP) and C (agent). See contracts.md §RUN.
 *
 * Everything here is serializable data plus pure helpers. Persistence, CAS
 * transactions and TaskCenter enqueueing belong to E's command layer.
 */

// ---------------------------------------------------------------------------
// Run identity and read model
// ---------------------------------------------------------------------------

export const RunStatusSchema = z.enum([
  "planning",
  "running",
  "paused",
  "completed",
  "cancelled",
  "blocked",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ExecutionModeSchema = z.enum(["auto", "preview", "interactive"]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const RunRefSchema = z
  .object({ planId: PlanIdSchema, revision: NonNegativeIntSchema })
  .strict();
export type RunRef = z.infer<typeof RunRefSchema>;

/** The read model behind the single production home page (I) and agent (C). */
export const RunViewSchema = z
  .object({
    runId: PlanIdSchema,
    projectId: PlanIdSchema,
    scenario: PlanScenarioSchema,
    status: RunStatusSchema,
    /** Optimistic revision of the run row itself — commands CAS against it. */
    revision: NonNegativeIntSchema,
    planRef: RunRefSchema,
    executionMode: ExecutionModeSchema,
    expectedDeliverables: z.array(PlanIdSchema).max(500),
    completedDeliverables: z.array(PlanIdSchema).max(500).default([]),
    missingDeliverables: z.array(PlanIdSchema).max(500).default([]),
    pendingDecisions: z.array(PlanIdSchema).max(200).default([]),
    budgetView: z.lazy(() => BudgetViewSchema),
    blockedReason: z.string().max(2000).nullable().default(null),
    /** Event cursor the client last acknowledged; readRun returns the current one. */
    eventsCursor: NonNegativeIntSchema.default(0),
    createdAtMs: NonNegativeIntSchema,
    updatedAtMs: NonNegativeIntSchema,
  })
  .strict();
export type RunView = z.infer<typeof RunViewSchema>;

// ---------------------------------------------------------------------------
// Operation identity — the logical dedup key and its attempts
// ---------------------------------------------------------------------------

export const OperationTypeSchema = z.enum([
  "prepare_materials",
  "generate_media",
  "assess_quality",
  "repair_media",
  "compose_timeline",
  "deliver_artifact",
]);
export type OperationType = z.infer<typeof OperationTypeSchema>;

/** Logical operation identity: (runId, planRevision, targetId, type, inputHash). */
export const OperationKeySpec = z
  .object({
    runId: PlanIdSchema,
    planRevision: NonNegativeIntSchema,
    targetId: PlanIdSchema,
    operationType: OperationTypeSchema,
    inputHash: z.string().min(1).max(256),
  })
  .strict();
export type OperationKey = z.infer<typeof OperationKeySpec>;

/** Canonical `operationKey` string persisted in production_operations. */
export function operationKeyString(spec: OperationKey): string {
  return [spec.runId, spec.planRevision, spec.operationType, spec.targetId, spec.inputHash].join(
    "::",
  );
}

/** Stable input hash over any JSON-safe operation input. */
export function operationInputHash(
  input: unknown,
  hash: (value: string) => string = defaultStableHash,
): string {
  return hash(canonicalSnapshotJson(input));
}

export const OperationAttemptStateSchema = z.enum([
  "registered",
  "queued",
  "running",
  "succeeded",
  "failed",
  "exhausted",
]);
export type OperationAttemptState = z.infer<typeof OperationAttemptStateSchema>;

/**
 * One attempt of one logical operation. Attempts 1..N share the operationKey;
 * taskId/jobId belong to the attempt, never to the operation itself.
 */
export const OperationRecordSchema = z
  .object({
    operationKey: z.string().min(1),
    attempt: PositiveIntSchema,
    state: OperationAttemptStateSchema,
    inputHash: z.string().min(1).max(256),
    taskId: PlanIdSchema.nullable().default(null),
    remoteHandle: z.string().min(1).max(200).nullable().default(null),
    /** Deliverable/candidate refs produced by this attempt. */
    outputRefs: z.array(PlanIdSchema).max(200).default([]),
    updatedAtMs: NonNegativeIntSchema,
  })
  .strict();
export type OperationRecord = z.infer<typeof OperationRecordSchema>;

export type OperationIdempotency =
  | { action: "reuse"; record: OperationRecord }
  | { action: "new_attempt"; reason: "no_record" | "previous_failed" | "user_regenerate" }
  | { action: "conflict"; reason: "input_mismatch" | "in_flight" };

/**
 * Idempotency decision for one reconcile/registration input.
 * Same key + same input + succeeded → reuse the recorded outputs; same key +
 * different input → conflict (never silently double-produce); an attempt still
 * in flight → conflict until it settles; explicit user regeneration is a NEW
 * attempt, not a duplicate confirmation.
 */
export function resolveOperationIdempotency(input: {
  incoming: OperationKey;
  existing?: OperationRecord | null;
  userRequestedRegeneration?: boolean;
}): OperationIdempotency {
  if (input.userRequestedRegeneration) {
    return { action: "new_attempt", reason: "user_regenerate" };
  }
  const existing = input.existing;
  if (!existing) return { action: "new_attempt", reason: "no_record" };
  if (existing.inputHash !== input.incoming.inputHash) {
    return { action: "conflict", reason: "input_mismatch" };
  }
  if (existing.state === "succeeded") return { action: "reuse", record: existing };
  if (
    existing.state === "registered" ||
    existing.state === "queued" ||
    existing.state === "running"
  ) {
    return { action: "conflict", reason: "in_flight" };
  }
  return { action: "new_attempt", reason: "previous_failed" };
}

// ---------------------------------------------------------------------------
// Run events — append-only facts with a stable payload version
// ---------------------------------------------------------------------------

export const RunEventTypeSchema = z.enum([
  "run_started",
  "run_paused",
  "run_resumed",
  "run_cancelled",
  "run_blocked",
  "run_completed",
  "decision_requested",
  "decision_resolved",
  "operation_registered",
  "operation_enqueued",
  "operation_succeeded",
  "operation_failed",
  "revision_committed",
  "budget_recorded",
  "deliverable_completed",
  // --- Native audio+video workflow events (2026-09-11) ---
  /**
   * A native audio+video generation operation has been submitted to a provider.
   * The payload contains model, mode, and reference details.
   */
  "native_generation_started",
  /**
   * A native media candidate has been produced by a combined audio+video model
   * (H3 FL2VA/Ref2VA, Seedance 2.5). The payload references the candidate id
   * and includes hasNativeAudio=true.
   */
  "native_candidate_generated",
  /**
   * Joint audio+video quality assessment of a native candidate. Replaces the
   * legacy pattern of separate video quality + audio quality assessments.
   */
  "native_quality_assessed",
  /**
   * A plan revision that introduces or modifies native audio+video operations
   * in the operation graph. Logged when the graph is first saved and on every
   * edit that adds/removes native generation nodes.
   */
  "native_graph_committed",
]);
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

export const RunEventSchema = z
  .object({
    runId: PlanIdSchema,
    /** 1-based per-run sequence; unique(runId, seq). */
    seq: PositiveIntSchema,
    type: RunEventTypeSchema,
    operationKey: z.string().min(1).nullable().default(null),
    payloadSchemaVersion: PositiveIntSchema.default(1),
    /** JSON-safe event body — facts only, never secrets or full model output. */
    payload: z.record(z.unknown()).default({}),
    actor: z.string().min(1).max(200).nullable().default(null),
    /** Outbox dedup: idempotency key of the intent that produced this event. */
    requestId: z.string().min(1).max(200).nullable().default(null),
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
export type RunEvent = z.infer<typeof RunEventSchema>;

// ---------------------------------------------------------------------------
// Creative decisions — never mixed with tool approvals or budget vouchers
// ---------------------------------------------------------------------------

export const DecisionKindSchema = z.enum([
  "direction",
  "fact_revision",
  "preview_approval",
  "style",
  "voice",
  "scope_change",
]);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

export const DecisionAnswerSchema = z
  .object({
    /** approved / revised / cancelled — a new event, old answers are kept. */
    resolution: z.enum(["approved", "revised", "cancelled"]),
    payload: z.record(z.unknown()).default({}),
    /** Server-authenticated user; the model can never pass a string for this. */
    answeredBy: z.string().min(1).max(200),
    answeredAtMs: NonNegativeIntSchema,
  })
  .strict();
export type DecisionAnswer = z.infer<typeof DecisionAnswerSchema>;

export const RunDecisionSchema = z
  .object({
    decisionId: PlanIdSchema,
    runId: PlanIdSchema,
    kind: DecisionKindSchema,
    question: z.string().min(1).max(4000),
    /** Hash of the run/plan snapshot the question was asked against. */
    snapshotHash: z.string().min(1).max(256),
    status: z.enum(["pending", "resolved"]).default("pending"),
    answers: z.array(DecisionAnswerSchema).max(20).default([]),
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
export type RunDecision = z.infer<typeof RunDecisionSchema>;

/** Tool-approval vocabulary that must never appear inside a creative decision. */
const TOOL_APPROVAL_KEY_PATTERN = /^(toolCallId|toolName|toolApproval|approvedTools)$/i;

/**
 * Apply one answer to a decision. Pure — persistence and event appending are
 * E's. Guards:
 * - the displayed snapshot must match the asked snapshot (stale answers are
 *   rejected, never overwrite);
 * - already-resolved decisions accept no further answer;
 * - tool-approval fields cannot ride along in a creative decision.
 */
export function applyDecisionAnswer(input: {
  decision: RunDecision;
  answer: DecisionAnswer;
  displayedSnapshotHash: string;
}): ProductionResult<{ decision: RunDecision }> {
  const { decision, answer, displayedSnapshotHash } = input;
  for (const key of Object.keys(answer.payload)) {
    if (TOOL_APPROVAL_KEY_PATTERN.test(key)) {
      return productionError(
        "invalid_input",
        "tool approval fields cannot be part of a creative decision",
        { details: { field: key } },
      );
    }
  }
  if (decision.status === "resolved") {
    return productionError("stale_revision", "decision already resolved", {
      details: { decisionId: decision.decisionId },
    });
  }
  if (displayedSnapshotHash !== decision.snapshotHash) {
    return productionError("stale_revision", "decision snapshot is out of date", {
      details: { decisionId: decision.decisionId, displayed: displayedSnapshotHash },
    });
  }
  return productionOk({
    decision: {
      ...decision,
      status: "resolved" as const,
      answers: [...decision.answers, answer],
    },
  });
}

// ---------------------------------------------------------------------------
// Budget vouchers — append-only amounts, corrections reference their original
// ---------------------------------------------------------------------------

export const BudgetEventTypeSchema = z.enum([
  "authorization",
  "reservation",
  "actual",
  "release",
  "correction",
]);
export type BudgetEventType = z.infer<typeof BudgetEventTypeSchema>;

/** Minor-unit integer or the explicit string "unknown" — unknown is not zero. */
export const BudgetAmountSchema = z.union([z.number().int().nonnegative(), z.literal("unknown")]);
export type BudgetAmount = z.infer<typeof BudgetAmountSchema>;

export const BudgetEventSchema = z
  .object({
    eventKey: z.string().min(1).max(256),
    runId: PlanIdSchema,
    operationKey: z.string().min(1).nullable().default(null),
    attempt: PositiveIntSchema.nullable().default(null),
    type: BudgetEventTypeSchema,
    currency: z.string().min(3).max(8),
    amount: BudgetAmountSchema,
    quoteVersion: z.string().min(1).max(100).nullable().default(null),
    sourceId: z.string().min(1).max(200).nullable().default(null),
    /** Corrections point at the voucher they adjust; amounts are never edited. */
    reversalOf: z.string().min(1).max(256).nullable().default(null),
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
export type BudgetEvent = z.infer<typeof BudgetEventSchema>;

export const BudgetViewSchema = z
  .object({
    currency: z.string().min(3).max(8).nullable(),
    reservedMinor: z.number().int().nonnegative(),
    actualMinor: z.number().int().nonnegative(),
    releasedMinor: z.number().int().nonnegative(),
    /** True when any open reservation/actual amount is unknown. */
    hasUnknownAmount: z.boolean(),
    authorizationMinor: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type BudgetView = z.infer<typeof BudgetViewSchema>;

/**
 * Fold budget events into a view. Corrections are negative vouchers that
 * reference the original event and land in the original's bucket; actuals
 * convert a reservation of the SAME operation (matched by operationKey).
 * Amounts are never edited in place — the view is a pure recomputation.
 */
export function applyBudgetEvents(events: readonly BudgetEvent[]): BudgetView {
  const view: BudgetView = {
    currency: null,
    reservedMinor: 0,
    actualMinor: 0,
    releasedMinor: 0,
    hasUnknownAmount: false,
    authorizationMinor: null,
  };
  // A ledger read is not guaranteed to return vouchers in append order. Keep
  // the first occurrence of a key (the command layer rejects conflicting
  // duplicates) and process every correction after the voucher it references.
  // Without this normalization a correction that arrives before its original
  // is silently ignored and a later replay changes the computed balance.
  const byKey = new Map<string, BudgetEvent>();
  for (const event of events) if (!byKey.has(event.eventKey)) byKey.set(event.eventKey, event);
  const orderedEvents: BudgetEvent[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (event: BudgetEvent) => {
    if (visited.has(event.eventKey)) return;
    // A malformed correction cycle must not recurse forever. The command
    // schema normally prevents this at write time; folding remains total for
    // defensive reads of legacy data.
    if (visiting.has(event.eventKey)) return;
    visiting.add(event.eventKey);
    if (event.reversalOf) {
      const original = byKey.get(event.reversalOf);
      if (original) visit(original);
    }
    visiting.delete(event.eventKey);
    visited.add(event.eventKey);
    orderedEvents.push(event);
  };
  for (const event of events) visit(event);
  const seenEventKeys = new Set<string>();
  // An operation can have several attempts. Reservations and actual charges
  // must consume only the same operation+attempt; operationKey alone lets a
  // late callback from attempt A eat the reservation for attempt B.
  const reservationKey = (event: {
    operationKey: string | null;
    attempt: number | null;
  }): string | null =>
    event.operationKey === null ? null : `${event.operationKey}::${event.attempt ?? "none"}`;
  const openReservations = new Map<string, number>();
  const UNBOUND_RESERVATION_KEY = "__unbound__";
  // Unknown reservations need voucher identity rather than only a bucket key:
  // two attempts may both be unknown, and one release must not clear both.
  const unknownReservations = new Map<string, string[]>();
  const unknownReservationKeys = new Map<string, string>();
  const cancelledUnknownReservations = new Set<string>();
  const unknownActuals = new Set<string>();
  const actualConsumption = new Map<string, number>();
  const unknownActualConsumption = new Map<string, string | null>();
  const releaseConsumption = new Map<string, Map<string, number>>();
  const unknownReleaseConsumption = new Map<string, string[]>();

  const adjustOpenReservation = (key: string | null, delta: number): number => {
    if (!key) return 0;
    const current = openReservations.get(key) ?? 0;
    const next = Math.max(0, current + delta);
    openReservations.set(key, next);
    return delta < 0 ? current - next : next - current;
  };
  const consumeReservation = (key: string | null, amount: number): number =>
    adjustOpenReservation(key, -Math.max(0, amount));
  const addUnknownReservation = (key: string, voucher: string) => {
    const bucket = unknownReservations.get(key) ?? [];
    bucket.push(voucher);
    unknownReservations.set(key, bucket);
    unknownReservationKeys.set(voucher, key);
  };
  const takeUnknownReservation = (key: string | null): string | null => {
    const candidates = key ? [key] : [...unknownReservations.keys()];
    for (const candidate of candidates) {
      const bucket = unknownReservations.get(candidate);
      const voucher = bucket?.shift();
      if (!voucher) continue;
      if (bucket?.length) unknownReservations.set(candidate, bucket);
      else unknownReservations.delete(candidate);
      return voucher;
    }
    return null;
  };
  const restoreUnknownReservation = (voucher: string) => {
    if (cancelledUnknownReservations.has(voucher)) return;
    const key = unknownReservationKeys.get(voucher);
    if (!key) return;
    const bucket = unknownReservations.get(key) ?? [];
    if (!bucket.includes(voucher)) bucket.push(voucher);
    unknownReservations.set(key, bucket);
  };
  const removeUnknownReservation = (voucher: string) => {
    const key = unknownReservationKeys.get(voucher);
    if (!key) return;
    const bucket = unknownReservations.get(key);
    if (!bucket) return;
    const remaining = bucket.filter((candidate) => candidate !== voucher);
    if (remaining.length) unknownReservations.set(key, remaining);
    else unknownReservations.delete(key);
  };
  const refreshUnknown = () => {
    view.hasUnknownAmount = unknownReservations.size > 0 || unknownActuals.size > 0;
  };

  for (const event of orderedEvents) {
    // A replayed ledger read can contain the same voucher more than once
    // (older stores had no unique index). Folding it once keeps accounting
    // idempotent while the command layer still rejects conflicting bodies.
    if (seenEventKeys.has(event.eventKey)) continue;
    seenEventKeys.add(event.eventKey);
    const key = reservationKey(event);
    const ledgerKey = key ?? UNBOUND_RESERVATION_KEY;
    const isReversal = event.reversalOf !== null;
    const original = isReversal ? byKey.get(event.reversalOf as string) : undefined;
    const bucket = isReversal ? (original?.type ?? "correction") : event.type;
    if (view.currency === null) view.currency = event.currency;
    if (event.amount === "unknown") {
      if (bucket === "reservation") {
        if (isReversal) {
          const originalKey = event.reversalOf as string;
          cancelledUnknownReservations.add(originalKey);
          removeUnknownReservation(originalKey);
        } else {
          addUnknownReservation(ledgerKey, event.eventKey);
        }
      } else if (bucket === "actual") {
        if (isReversal) {
          const originalKey = event.reversalOf as string;
          unknownActuals.delete(originalKey);
          const consumedReservation = unknownActualConsumption.get(originalKey);
          if (consumedReservation) restoreUnknownReservation(consumedReservation);
          unknownActualConsumption.delete(originalKey);
        } else {
          const consumedReservation = takeUnknownReservation(key);
          unknownActuals.add(event.eventKey);
          unknownActualConsumption.set(event.eventKey, consumedReservation);
        }
      } else if (bucket === "release") {
        if (isReversal) {
          const consumed = unknownReleaseConsumption.get(event.reversalOf as string) ?? [];
          for (const voucher of consumed) restoreUnknownReservation(voucher);
        } else {
          const consumed = takeUnknownReservation(key);
          unknownReleaseConsumption.set(event.eventKey, consumed ? [consumed] : []);
        }
      }
      refreshUnknown();
      continue;
    }
    if (view.currency === null) view.currency = event.currency;
    const sign = isReversal ? -1 : 1;
    switch (bucket) {
      case "authorization":
        view.authorizationMinor = Math.max(0, (view.authorizationMinor ?? 0) + sign * event.amount);
        break;
      case "reservation":
        view.reservedMinor = Math.max(0, view.reservedMinor + sign * event.amount);
        adjustOpenReservation(ledgerKey, sign * event.amount);
        break;
      case "actual": {
        view.actualMinor = Math.max(0, view.actualMinor + sign * event.amount);
        if (isReversal) {
          const consumed = actualConsumption.get(event.reversalOf as string) ?? 0;
          const originalEvent = byKey.get(event.reversalOf as string);
          const originalKey = originalEvent ? reservationKey(originalEvent) : key;
          adjustOpenReservation(originalKey, consumed);
          view.reservedMinor = Math.max(0, view.reservedMinor + consumed);
        } else {
          const consumed = consumeReservation(ledgerKey, event.amount);
          actualConsumption.set(event.eventKey, consumed);
          view.reservedMinor = Math.max(0, view.reservedMinor - consumed);
        }
        break;
      }
      case "release":
        view.releasedMinor = Math.max(0, view.releasedMinor + sign * event.amount);
        if (isReversal) {
          const released = releaseConsumption.get(event.reversalOf as string) ?? new Map();
          let restored = 0;
          for (const [releasedKey, amount] of released) {
            restored += adjustOpenReservation(releasedKey, amount);
          }
          view.reservedMinor = Math.max(0, view.reservedMinor + restored);
        } else {
          const released = new Map<string, number>();
          if (key) {
            const adjusted = adjustOpenReservation(key, -event.amount);
            if (adjusted > 0) released.set(key, adjusted);
          } else {
            // Legacy release vouchers may be unbound. Preserve that format by
            // consuming open reservations deterministically; operation-bound
            // release/actual events always use the attempt-specific key.
            let remaining = event.amount;
            for (const [candidateKey, open] of openReservations) {
              if (remaining <= 0) break;
              const adjusted = adjustOpenReservation(candidateKey, -remaining);
              if (adjusted > 0) {
                released.set(candidateKey, adjusted);
                remaining -= adjusted;
              }
            }
          }
          releaseConsumption.set(event.eventKey, released);
          const consumed = [...released.values()].reduce((sum, amount) => sum + amount, 0);
          view.reservedMinor = Math.max(0, view.reservedMinor - consumed);
        }
        break;
      case "correction":
        // Corrections always carry reversalOf; without a resolvable target
        // they change nothing.
        break;
    }
  }
  return view;
}

/**
 * A hard amount cap is only enforceable while every amount is known. An
 * unknown amount plus a hard cap is never compatible — the run must pause and
 * ask, not assume zero and continue.
 */
export function checkBudgetHardCap(options: {
  view: BudgetView;
  hardCapMinor: number | null;
}): ProductionResult<{ withinCap: boolean }> {
  const { view, hardCapMinor } = options;
  if (hardCapMinor === null) return productionOk({ withinCap: true });
  if (view.hasUnknownAmount) {
    return productionError(
      "out_of_range",
      "unknown amounts cannot coexist with a hard budget cap",
      { recoverable: true, details: { hardCapMinor } },
    );
  }
  const committed = view.reservedMinor + view.actualMinor;
  if (committed > hardCapMinor) {
    return productionError("out_of_range", "committed budget exceeds the hard cap", {
      recoverable: false,
      details: { committed, hardCapMinor },
    });
  }
  return productionOk({ withinCap: true });
}

// ---------------------------------------------------------------------------
// Run commands — the shared entrypoints HTTP (I) and the agent (C) both call
// ---------------------------------------------------------------------------

export const StartProductionRunInputSchema = z
  .object({
    projectId: PlanIdSchema,
    planRef: RunRefSchema,
    deliverableIds: z.array(PlanIdSchema).min(1).max(500),
    executionMode: ExecutionModeSchema,
    requestId: z.string().min(1).max(200),
    /** Run-row revision expectation for idempotent retries of the same start. */
    expectedRevision: NonNegativeIntSchema.default(0),
    actor: z.string().min(1).max(200),
  })
  .strict();
export type StartProductionRunInput = z.infer<typeof StartProductionRunInputSchema>;

export const ResolveRunDecisionInputSchema = z
  .object({
    runId: PlanIdSchema,
    decisionId: PlanIdSchema,
    displayedSnapshotHash: z.string().min(1).max(256),
    answer: DecisionAnswerSchema,
  })
  .strict();
export type ResolveRunDecisionInput = z.infer<typeof ResolveRunDecisionInputSchema>;

export const ControlRunInputSchema = z
  .object({
    runId: PlanIdSchema,
    action: z.enum(["pause", "resume", "cancel"]),
    reason: z.string().max(2000).optional(),
    actor: z.string().min(1).max(200),
  })
  .strict();
export type ControlRunInput = z.infer<typeof ControlRunInputSchema>;

export const ProposeRevisionInputSchema = z
  .object({
    runId: PlanIdSchema,
    patch: PlanPatchSchema,
    actor: z.string().min(1).max(200),
  })
  .strict();
export type ProposeRevisionInput = z.infer<typeof ProposeRevisionInputSchema>;

export const ReadRunInputSchema = z.object({ runId: PlanIdSchema }).strict();
export type ReadRunInput = z.infer<typeof ReadRunInputSchema>;

const RUN_COMMAND_SCHEMAS = {
  start: StartProductionRunInputSchema,
  decision: ResolveRunDecisionInputSchema,
  control: ControlRunInputSchema,
  revision: ProposeRevisionInputSchema,
  read: ReadRunInputSchema,
} as const;

export function validateRunCommand<K extends keyof typeof RUN_COMMAND_SCHEMAS>(
  kind: K,
  input: unknown,
): ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>> {
  const parsed = RUN_COMMAND_SCHEMAS[kind].safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "run command schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    }) as ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>>;
  }
  return productionOk(parsed.data) as ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>>;
}
