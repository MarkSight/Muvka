import { createHash } from "node:crypto";
import { type MarkArtLandDb, productionEvents, productionRuns } from "@markartland/db";
import {
  type DecisionAnswer,
  type ResolveRunDecisionInput,
  type RunDecision,
  RunDecisionSchema,
  applyDecisionAnswer,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendRunEvent } from "./dataObjects/productionRunCommands";

/**
 * E-02 — durable creative decisions for a production run.
 *
 * A decision is represented by a `decision_requested` fact followed by one
 * `decision_resolved` fact. The event log is authoritative; the latest
 * answer is projected for reads and old answers/events are never overwritten.
 * Tool permissions and agent sessions intentionally do not participate in
 * this model. Resolution requires the authenticated server user identity,
 * which is supplied out-of-band in the operation context (or as the explicit
 * fourth argument for adapters that keep auth separate from the context).
 */

export interface RequestProductionDecisionInput {
  runId: string;
  decisionId: string;
  kind: RunDecision["kind"];
  question: string;
  snapshotHash: string;
  requestId: string;
}

export interface AuthenticatedProductionContext extends OperationContext {
  /** Set by the authenticated HTTP/agent adapter; never model supplied. */
  authenticatedActorId?: string;
}

export interface ProductionDecisionResult {
  decision: RunDecision;
  event?: { seq: number; type: string; requestId: string | null };
  reused?: boolean;
}

function contextActorId(context: OperationContext, explicit?: string): string | null {
  const value = explicit ?? (context as AuthenticatedProductionContext).authenticatedActorId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function ownedRun(db: MarkArtLandDb, context: OperationContext, runId: string) {
  const projectId = context.projectId?.trim();
  if (!projectId)
    return { error: domainFailure("invalid_input", "projectId is required") } as const;
  const run = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, runId), eq(productionRuns.projectId, projectId)))
    .get();
  if (!run) return { error: domainFailure("not_found", "run not found") } as const;
  return { run } as const;
}

function eventHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function requestedDecisionHash(input: RequestProductionDecisionInput): string {
  // createdAtMs is assigned by this command and must not make a replay look
  // like a different request.
  return eventHash({
    runId: input.runId,
    decisionId: input.decisionId,
    kind: input.kind,
    question: input.question.trim(),
    snapshotHash: input.snapshotHash,
  });
}

function decisionFromEvents(
  db: MarkArtLandDb,
  runId: string,
  decisionId: string,
): { decision: RunDecision; event: typeof productionEvents.$inferSelect } | null {
  const events = db
    .select()
    .from(productionEvents)
    .where(eq(productionEvents.runId, runId))
    .all()
    .sort((a, b) => a.seq - b.seq);
  const requested = events.find(
    (event) =>
      event.type === "decision_requested" &&
      (event.payload as { decisionId?: unknown }).decisionId === decisionId,
  );
  if (!requested) return null;
  const parsed = RunDecisionSchema.safeParse(requested.payload);
  if (!parsed.success) return null;
  const resolved = events.find(
    (event) =>
      event.type === "decision_resolved" &&
      (event.payload as { decisionId?: unknown }).decisionId === decisionId,
  );
  if (!resolved) return { decision: parsed.data, event: requested };
  const body = resolved.payload as { answer?: unknown };
  const answer = body.answer;
  if (!answer || typeof answer !== "object") return null;
  const applied = applyDecisionAnswer({
    decision: parsed.data,
    answer: answer as DecisionAnswer,
    displayedSnapshotHash: parsed.data.snapshotHash,
  });
  if (!applied.ok) return null;
  return { decision: applied.value.decision, event: resolved };
}

function validateRequest(input: RequestProductionDecisionInput): DomainResult<RunDecision> {
  if (
    !input.runId.trim() ||
    !input.decisionId.trim() ||
    !input.question.trim() ||
    !input.snapshotHash.trim() ||
    !input.requestId.trim()
  ) {
    return domainFailure(
      "invalid_input",
      "runId, decisionId, question, snapshotHash and requestId are required",
    );
  }
  const decision = RunDecisionSchema.safeParse({
    decisionId: input.decisionId,
    runId: input.runId,
    kind: input.kind,
    question: input.question.trim(),
    snapshotHash: input.snapshotHash,
    status: "pending",
    answers: [],
    createdAtMs: Date.now(),
  });
  return decision.success
    ? domainSuccess(decision.data)
    : domainFailure("invalid_input", "production decision failed schema validation", {
        details: decision.error.issues.slice(0, 20),
      });
}

export function requestProductionDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  input: RequestProductionDecisionInput,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const parsed = validateRequest(input);
  if (!parsed.ok) return parsed;
  const priorRequest = db
    .select()
    .from(productionEvents)
    .where(
      and(eq(productionEvents.runId, input.runId), eq(productionEvents.requestId, input.requestId)),
    )
    .get();
  const bodyHash = requestedDecisionHash(input);
  if (priorRequest) {
    if (priorRequest.requestHash !== bodyHash) {
      return domainFailure(
        "version_conflict",
        "same requestId was used for different decision content",
        {
          retryable: false,
        },
      );
    }
    const existing = decisionFromEvents(db, input.runId, input.decisionId);
    if (!existing)
      return domainFailure("operation_failed", "decision event could not be projected");
    return domainSuccess(
      {
        decision: existing.decision,
        event: {
          seq: existing.event.seq,
          type: existing.event.type,
          requestId: existing.event.requestId,
        },
        reused: true,
      },
      [],
      { reused: true },
    );
  }
  const existingDecision = decisionFromEvents(db, input.runId, input.decisionId);
  if (existingDecision) {
    const same =
      existingDecision.decision.kind === input.kind &&
      existingDecision.decision.question === input.question.trim() &&
      existingDecision.decision.snapshotHash === input.snapshotHash;
    if (!same)
      return domainFailure(
        "version_conflict",
        "decisionId already identifies different decision content",
      );
    return domainSuccess(
      {
        decision: existingDecision.decision,
        event: {
          seq: existingDecision.event.seq,
          type: existingDecision.event.type,
          requestId: existingDecision.event.requestId,
        },
        reused: true,
      },
      [],
      { reused: true },
    );
  }
  const event = appendRunEvent(db, {
    runId: input.runId,
    projectId: runCheck.run.projectId,
    type: "decision_requested",
    payload: parsed.value as unknown as Record<string, unknown>,
    actor: context.actor,
    requestId: input.requestId,
    requestHash: bodyHash,
  });
  if (!event.ok) return event;
  return domainSuccess({
    decision: parsed.value,
    event: { seq: event.value.seq, type: event.value.type, requestId: event.value.requestId },
  });
}

export function readProductionDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
  decisionId: string,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const projected = decisionFromEvents(db, runId, decisionId);
  if (!projected) return domainFailure("not_found", "production decision not found or is corrupt");
  return domainSuccess({
    decision: projected.decision,
    event: {
      seq: projected.event.seq,
      type: projected.event.type,
      requestId: projected.event.requestId,
    },
  });
}

/** Resolve a pending decision using the server-authenticated user id. */
export function resolveRunDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ResolveRunDecisionInput,
  authenticatedActorId?: string,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  if (context.actor !== "user") {
    return domainFailure(
      "invalid_transition",
      "only an authenticated user can resolve a production decision",
    );
  }
  const actorId = contextActorId(context, authenticatedActorId);
  if (!actorId) {
    return domainFailure(
      "invalid_transition",
      "authenticated user identity is required to resolve a decision",
    );
  }
  if (input.answer.answeredBy !== actorId) {
    return domainFailure(
      "invalid_transition",
      "decision answer identity does not match the authenticated user",
    );
  }
  const requestId = `${context.operationId}:decision:${input.decisionId}`;
  const requestHash = eventHash({
    decisionId: input.decisionId,
    answer: input.answer,
    displayedSnapshotHash: input.displayedSnapshotHash,
  });
  const existingEvent = db
    .select()
    .from(productionEvents)
    .where(and(eq(productionEvents.runId, input.runId), eq(productionEvents.requestId, requestId)))
    .get();
  if (existingEvent) {
    if (existingEvent.requestHash !== requestHash)
      return domainFailure(
        "version_conflict",
        "decision resolution request was reused with different content",
      );
    const projected = decisionFromEvents(db, input.runId, input.decisionId);
    return projected
      ? domainSuccess(
          {
            decision: projected.decision,
            event: {
              seq: projected.event.seq,
              type: projected.event.type,
              requestId: projected.event.requestId,
            },
            reused: true,
          },
          [],
          { reused: true },
        )
      : domainFailure("operation_failed", "decision resolution could not be projected");
  }
  const current = decisionFromEvents(db, input.runId, input.decisionId);
  if (!current) return domainFailure("not_found", "production decision not found");
  const applied = applyDecisionAnswer({
    decision: current.decision,
    answer: input.answer,
    displayedSnapshotHash: input.displayedSnapshotHash,
  });
  if (!applied.ok) {
    return domainFailure(
      applied.code === "stale_revision" ? "version_conflict" : "invalid_input",
      applied.message,
      {
        retryable: false,
        details: applied.details,
      },
    );
  }
  const event = appendRunEvent(db, {
    runId: input.runId,
    projectId: runCheck.run.projectId,
    type: "decision_resolved",
    payload: {
      decisionId: input.decisionId,
      displayedSnapshotHash: input.displayedSnapshotHash,
      answer: input.answer,
    },
    actor: actorId,
    requestId,
    requestHash,
  });
  if (!event.ok) return event;
  return domainSuccess({
    decision: applied.value.decision,
    event: { seq: event.value.seq, type: event.value.type, requestId: event.value.requestId },
  });
}

/** Alias matching the RUN contract wording used by HTTP adapters. */
export const resolveProductionDecision = resolveRunDecision;
