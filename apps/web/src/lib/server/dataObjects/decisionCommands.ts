import {
  type DbTransaction,
  type MarkArtLandDb,
  agentDecisionCandidates,
  agentSessions,
  creativeMemory,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { createCreativeMemory, deleteCreativeMemory } from "./narrativeCommands";

export type DecisionCandidate = typeof agentDecisionCandidates.$inferSelect;
export type ConfirmedDecision = typeof creativeMemory.$inferSelect;
export type DecisionCandidateStatus = "provisional" | "confirmed" | "rejected";

export interface CreateDecisionCandidateInput {
  sessionId: string;
  turnId: string;
  fingerprint: string;
  decisionKey: string;
  title?: string;
  content: string;
}

export interface EditDecisionCandidateInput {
  decisionKey?: string;
  title?: string;
  content?: string;
}

export interface ConfirmDecisionCandidateInput {
  /** Authenticated user id. OperationContext.actor alone is not an identity. */
  actorId: string;
  /** May be supplied only after the caller has shown the returned conflict details to the user. */
  conflictResolution?: "keep_both";
}

export interface DecisionConflict {
  decisionKey: string;
  existing: Array<
    Pick<
      ConfirmedDecision,
      | "id"
      | "title"
      | "content"
      | "sourceSessionId"
      | "sourceTurnId"
      | "confirmedAt"
      | "confirmedBy"
    >
  >;
  candidate: Pick<
    DecisionCandidate,
    "id" | "title" | "content" | "sessionId" | "turnId" | "fingerprint"
  >;
  actions: readonly ["merge", "keep_both"];
}

export interface ConfirmDecisionResult {
  candidate: DecisionCandidate;
  decision: ConfirmedDecision;
}

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function requiredText(value: string, field: string): DomainResult<string> {
  const normalized = value.trim();
  return normalized
    ? domainSuccess(normalized)
    : domainFailure("invalid_input", `${field} must not be blank`);
}

function requireHuman(context: OperationContext, actorId: string): DomainResult<string> {
  if (context.actor !== "user") {
    return domainFailure(
      "invalid_transition",
      "Decision confirmation, editing, rejection and deletion require a human user",
    );
  }
  return requiredText(actorId, "actorId");
}

function ownedCandidate(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
): DecisionCandidate | undefined {
  return db
    .select()
    .from(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
      ),
    )
    .get();
}

function ownedDecision(
  db: MarkArtLandDb,
  projectId: string,
  decisionId: string,
): ConfirmedDecision | undefined {
  return db
    .select()
    .from(creativeMemory)
    .where(
      and(
        eq(creativeMemory.projectId, projectId),
        eq(creativeMemory.id, decisionId),
        eq(creativeMemory.kind, "decision"),
      ),
    )
    .get();
}

function decisionConflicts(
  db: MarkArtLandDb,
  projectId: string,
  decisionKey: string,
): ConfirmedDecision[] {
  return db
    .select()
    .from(creativeMemory)
    .where(
      and(
        eq(creativeMemory.projectId, projectId),
        eq(creativeMemory.kind, "decision"),
        eq(creativeMemory.decisionKey, decisionKey),
      ),
    )
    .orderBy(desc(creativeMemory.confirmedAt), desc(creativeMemory.createdAt))
    .all();
}

function conflictDetails(
  candidate: DecisionCandidate,
  existing: ConfirmedDecision[],
): DecisionConflict {
  return {
    decisionKey: candidate.decisionKey,
    existing: existing.map((row) => ({
      id: row.id,
      title: row.title,
      content: row.content,
      sourceSessionId: row.sourceSessionId,
      sourceTurnId: row.sourceTurnId,
      confirmedAt: row.confirmedAt,
      confirmedBy: row.confirmedBy,
    })),
    candidate: {
      id: candidate.id,
      title: candidate.title,
      content: candidate.content,
      sessionId: candidate.sessionId,
      turnId: candidate.turnId,
      fingerprint: candidate.fingerprint,
    },
    actions: ["merge", "keep_both"],
  };
}

function traceWrite(
  context: OperationContext,
  action: string,
  objectId: string,
  state: string,
): void {
  auditOwner.event("state_write", {
    aggregate: "agent_decision_candidates",
    action,
    objectId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
    state,
  });
}

export function createDecisionCandidate(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: CreateDecisionCandidateInput,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const sessionId = requiredText(input.sessionId, "sessionId");
  const turnId = requiredText(input.turnId, "turnId");
  const fingerprint = requiredText(input.fingerprint, "fingerprint");
  const decisionKey = requiredText(input.decisionKey, "decisionKey");
  const content = requiredText(input.content, "content");
  if (!sessionId.ok) return sessionId;
  if (!turnId.ok) return turnId;
  if (!fingerprint.ok) return fingerprint;
  if (!decisionKey.ok) return decisionKey;
  if (!content.ok) return content;

  const session = db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(and(eq(agentSessions.id, sessionId.value), eq(agentSessions.projectId, projectId)))
    .get();
  if (!session) {
    return domainFailure(
      "invalid_relation",
      "Session does not belong to the operation project or is no longer available",
    );
  }

  const idempotency = and(
    eq(agentDecisionCandidates.projectId, projectId),
    eq(agentDecisionCandidates.sessionId, sessionId.value),
    eq(agentDecisionCandidates.turnId, turnId.value),
    eq(agentDecisionCandidates.fingerprint, fingerprint.value),
  );
  const existing = db.select().from(agentDecisionCandidates).where(idempotency).get();
  const normalizedTitle = input.title?.trim() ?? "";
  if (existing) {
    if (
      existing.decisionKey !== decisionKey.value ||
      existing.title !== normalizedTitle ||
      existing.content !== content.value
    ) {
      return domainFailure(
        "already_exists",
        "Candidate fingerprint already identifies different decision content",
        {
          details: {
            candidateId: existing.id,
            fingerprint: existing.fingerprint,
            existing: {
              decisionKey: existing.decisionKey,
              title: existing.title,
              content: existing.content,
            },
            proposed: {
              decisionKey: decisionKey.value,
              title: normalizedTitle,
              content: content.value,
            },
          },
        },
      );
    }
    return domainSuccess(existing, [], { reused: true });
  }

  const timestamp = now();
  const row: typeof agentDecisionCandidates.$inferInsert = {
    id: newId("decision_candidate"),
    projectId,
    sessionId: sessionId.value,
    turnId: turnId.value,
    fingerprint: fingerprint.value,
    decisionKey: decisionKey.value,
    title: normalizedTitle,
    content: content.value,
    status: "provisional",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(agentDecisionCandidates).values(row).onConflictDoNothing().run();
  const stored = db.select().from(agentDecisionCandidates).where(idempotency).get();
  if (!stored) return domainFailure("operation_failed", "Decision candidate was not persisted");
  const reused = stored.id !== row.id;
  if (
    reused &&
    (stored.decisionKey !== row.decisionKey ||
      stored.title !== row.title ||
      stored.content !== row.content)
  ) {
    return domainFailure(
      "already_exists",
      "Candidate fingerprint was concurrently assigned to different decision content",
      { details: { candidateId: stored.id, fingerprint: stored.fingerprint } },
    );
  }
  if (!reused) traceWrite(context, "create_candidate", stored.id, stored.status);
  return domainSuccess(
    stored,
    reused ? [] : [projectChange("agent_history", { projectId, objectId: stored.id })],
    { reused },
  );
}

export function listDecisionCandidates(
  db: MarkArtLandDb,
  context: OperationContext,
  options: { statuses?: DecisionCandidateStatus[]; sessionId?: string; limit?: number } = {},
): DomainResult<DecisionCandidate[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const filters = [eq(agentDecisionCandidates.projectId, projectId)];
  if (options.sessionId) filters.push(eq(agentDecisionCandidates.sessionId, options.sessionId));
  if (options.statuses?.length) {
    filters.push(inArray(agentDecisionCandidates.status, [...new Set(options.statuses)]));
  }
  const rows = db
    .select()
    .from(agentDecisionCandidates)
    .where(and(...filters))
    .orderBy(desc(agentDecisionCandidates.updatedAt), desc(agentDecisionCandidates.createdAt))
    .limit(limit)
    .all();
  return domainSuccess(rows);
}

export function getDecisionCandidate(
  db: MarkArtLandDb,
  context: OperationContext,
  candidateId: string,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const candidate = ownedCandidate(db, projectId, candidateId);
  return candidate
    ? domainSuccess(candidate)
    : domainFailure("not_found", "Decision candidate not found");
}

export function editDecisionCandidate(
  db: MarkArtLandDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
  patch: EditDecisionCandidateInput,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const current = ownedCandidate(db, projectId, candidateId);
  if (!current) return domainFailure("not_found", "Decision candidate not found");
  if (current.status !== "provisional") {
    return domainFailure(
      "invalid_transition",
      "Only provisional decision candidates can be edited",
    );
  }
  const values: Partial<typeof agentDecisionCandidates.$inferInsert> = { updatedAt: now() };
  if (patch.decisionKey !== undefined) {
    const decisionKey = requiredText(patch.decisionKey, "decisionKey");
    if (!decisionKey.ok) return decisionKey;
    values.decisionKey = decisionKey.value;
  }
  if (patch.title !== undefined) values.title = patch.title.trim();
  if (patch.content !== undefined) {
    const content = requiredText(patch.content, "content");
    if (!content.ok) return content;
    values.content = content.value;
  }
  db.update(agentDecisionCandidates)
    .set(values)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
        eq(agentDecisionCandidates.status, "provisional"),
      ),
    )
    .run();
  const updated = ownedCandidate(db, projectId, candidateId);
  if (!updated || updated.status !== "provisional") {
    return domainFailure(
      "version_conflict",
      "Decision candidate changed before the edit completed",
    );
  }
  traceWrite(context, "edit_candidate", candidateId, updated.status);
  return domainSuccess(updated, [
    projectChange("agent_history", { projectId, objectId: candidateId }),
  ]);
}

export function rejectDecisionCandidate(
  db: MarkArtLandDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const current = ownedCandidate(db, projectId, candidateId);
  if (!current) return domainFailure("not_found", "Decision candidate not found");
  if (current.status === "rejected") return domainSuccess(current, [], { reused: true });
  if (current.status !== "provisional") {
    return domainFailure("invalid_transition", "A confirmed decision candidate cannot be rejected");
  }
  const timestamp = now();
  const result = db
    .update(agentDecisionCandidates)
    .set({
      status: "rejected",
      rejectedAt: timestamp,
      rejectedBy: human.value,
      updatedAt: timestamp,
    })
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
        eq(agentDecisionCandidates.status, "provisional"),
      ),
    )
    .run();
  if (result.changes !== 1) {
    return domainFailure(
      "version_conflict",
      "Decision candidate changed before rejection completed",
    );
  }
  const rejected = ownedCandidate(db, projectId, candidateId);
  if (!rejected) return domainFailure("operation_failed", "Rejected candidate is unavailable");
  traceWrite(context, "reject_candidate", candidateId, rejected.status);
  return domainSuccess(rejected, [
    projectChange("agent_history", { projectId, objectId: candidateId }),
  ]);
}

export function confirmDecisionCandidate(
  db: MarkArtLandDb,
  context: OperationContext,
  candidateId: string,
  input: ConfirmDecisionCandidateInput,
): DomainResult<ConfirmDecisionResult> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, input.actorId);
  if (!human.ok) return human;
  const candidate = ownedCandidate(db, projectId, candidateId);
  if (!candidate) return domainFailure("not_found", "Decision candidate not found");
  if (candidate.status === "rejected") {
    return domainFailure("invalid_transition", "A rejected decision candidate cannot be confirmed");
  }
  if (candidate.status === "confirmed") {
    const decision = candidate.confirmedMemoryId
      ? ownedDecision(db, projectId, candidate.confirmedMemoryId)
      : undefined;
    return decision
      ? domainSuccess({ candidate, decision }, [], { reused: true })
      : domainFailure(
          "invalid_relation",
          "The confirmed decision was deleted or no longer belongs to this project",
        );
  }

  const conflicts = decisionConflicts(db, projectId, candidate.decisionKey);
  if (conflicts.length > 0 && input.conflictResolution !== "keep_both") {
    return domainFailure(
      "version_conflict",
      "A confirmed decision already uses this decision key",
      {
        details: conflictDetails(candidate, conflicts),
      },
    );
  }

  let result: DomainResult<ConfirmDecisionResult>;
  try {
    result = db.transaction((tx) => {
      const transactionalDb = tx as unknown as MarkArtLandDb;
      const current = ownedCandidate(transactionalDb, projectId, candidateId);
      if (!current) return domainFailure("not_found", "Decision candidate not found");
      if (current.status !== "provisional") {
        return domainFailure(
          "version_conflict",
          "Decision candidate changed before confirmation completed",
        );
      }
      const currentConflicts = decisionConflicts(transactionalDb, projectId, current.decisionKey);
      if (currentConflicts.length > 0 && input.conflictResolution !== "keep_both") {
        return domainFailure(
          "version_conflict",
          "A confirmed decision already uses this decision key",
          {
            details: conflictDetails(current, currentConflicts),
          },
        );
      }
      const timestamp = now();
      const memory = createCreativeMemory(transactionalDb, context, {
        kind: "decision",
        title: current.title,
        content: current.content,
        decisionKey: current.decisionKey,
        sourceSessionId: current.sessionId,
        sourceTurnId: current.turnId,
        candidateFingerprint: current.fingerprint,
        confirmedAt: timestamp,
        confirmedBy: human.value,
      });
      if (!memory.ok) return memory;
      const changed = tx
        .update(agentDecisionCandidates)
        .set({
          status: "confirmed",
          confirmedMemoryId: memory.value.id,
          confirmedAt: timestamp,
          confirmedBy: human.value,
          updatedAt: timestamp,
        })
        .where(
          and(
            eq(agentDecisionCandidates.projectId, projectId),
            eq(agentDecisionCandidates.id, candidateId),
            eq(agentDecisionCandidates.status, "provisional"),
          ),
        )
        .run();
      if (changed.changes !== 1) {
        throw new Error("candidate confirmation compare-and-set failed");
      }
      const confirmed = ownedCandidate(transactionalDb, projectId, candidateId);
      if (!confirmed) throw new Error("confirmed candidate could not be read back");
      const decision = ownedDecision(transactionalDb, projectId, memory.value.id);
      if (!decision) throw new Error("confirmed decision could not be read back");
      return domainSuccess({ candidate: confirmed, decision }, [
        ...memory.changes,
        projectChange("agent_history", { projectId, objectId: candidateId }),
      ]);
    });
  } catch {
    return domainFailure("operation_failed", "Decision confirmation could not be committed", {
      retryable: true,
    });
  }
  if (result.ok) traceWrite(context, "confirm_candidate", candidateId, "confirmed");
  return result;
}

export function listConfirmedDecisions(
  db: MarkArtLandDb,
  context: OperationContext,
): DomainResult<ConfirmedDecision[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(creativeMemory)
      .where(and(eq(creativeMemory.projectId, projectId), eq(creativeMemory.kind, "decision")))
      .orderBy(desc(creativeMemory.confirmedAt), desc(creativeMemory.createdAt))
      .all(),
  );
}

export function getConfirmedDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  decisionId: string,
): DomainResult<ConfirmedDecision> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const decision = ownedDecision(db, projectId, decisionId);
  return decision ? domainSuccess(decision) : domainFailure("not_found", "Decision not found");
}

export function deleteDecisionCandidate(
  db: MarkArtLandDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const result = db
    .delete(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
      ),
    )
    .run();
  if (result.changes > 0) traceWrite(context, "delete_candidate", candidateId, "deleted");
  return domainSuccess(
    { count: result.changes },
    result.changes > 0
      ? [projectChange("agent_history", { projectId, objectId: candidateId })]
      : [],
  );
}

export function deleteConfirmedDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  decisionId: string,
  actorId: string,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  if (!ownedDecision(db, projectId, decisionId)) {
    return domainSuccess({ count: 0 }, [], { reused: true });
  }
  const result = deleteCreativeMemory(db, context, [decisionId]);
  if (result.ok && result.value.count > 0) {
    traceWrite(context, "delete_confirmed_decision", decisionId, "deleted");
  }
  return result;
}

// Unified production decisions are run facts, not creative-memory rows and
// not tool approvals. Keep the legacy candidate/memory commands above intact;
// these exports let HTTP/agent adapters use one command owner for the RUN
// event stream without inventing session/turn identifiers.
export {
  readProductionDecision,
  requestProductionDecision,
  resolveProductionDecision,
  resolveRunDecision,
} from "../productionDecisions";
