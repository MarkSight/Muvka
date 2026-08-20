import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  agentContextPins,
  agentSessions,
  projects,
  scriptEpisodes,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, asc, eq } from "drizzle-orm";
import { type AgentTranscriptMessage, normalizeAgentTranscript } from "../agentTranscript";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

export interface ContextPinScope {
  sessionId: string;
  /** Omit for project/session scope; an id is always verified within the current project. */
  episodeId?: string;
}

export interface PinContextMessageInput extends ContextPinScope {
  messageId: string;
  order?: number;
}

export interface UpdateContextPinInput {
  enabled?: boolean;
  order?: number;
}

export interface ContextPinView {
  id: string;
  projectId: string;
  sessionId: string;
  episodeId: string;
  messageId: string;
  enabled: boolean;
  order: number;
  createdAt: number;
  updatedAt: number;
  /** Snapshot and hash never substitute for source text. */
  message: { state: "available"; content: string } | { state: "unavailable" };
}

type ScopeResolution = {
  projectId: string;
  sessionId: string;
  episodeId: string;
  transcript: ReturnType<typeof normalizeAgentTranscript>;
};

/** Keep command failure narrowing tied to the stable DomainFailure discriminator, not key presence. */
function isDomainFailure(value: ScopeResolution | DomainFailure): value is DomainFailure {
  return (value as DomainFailure).ok === false;
}

function requiredId(value: string | undefined, label: string): string | DomainFailure {
  const id = value?.trim();
  return id || domainFailure("invalid_input", `${label} is required`);
}

function validOrder(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 0;
}

function resolveScope(
  db: MarkArtLandDb,
  context: OperationContext,
  scope: ContextPinScope,
): ScopeResolution | DomainFailure {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const sessionId = requiredId(scope.sessionId, "sessionId");
  if (typeof sessionId !== "string") return sessionId;
  const episodeId = scope.episodeId?.trim() ?? "";
  if (scope.episodeId !== undefined && !episodeId) {
    return domainFailure("invalid_input", "episodeId must not be blank when provided");
  }
  if (!db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get()) {
    return domainFailure("not_found", "Project not found");
  }
  const session = db
    .select({ transcript: agentSessions.transcript })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!session) return domainFailure("not_found", "Agent session not found");
  if (
    episodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get()
  ) {
    return domainFailure("not_found", "Episode not found");
  }
  return {
    projectId,
    sessionId,
    episodeId,
    transcript: normalizeAgentTranscript(session.transcript),
  };
}

function messageById(
  transcript: ReturnType<typeof normalizeAgentTranscript>,
  messageId: string,
): AgentTranscriptMessage | undefined {
  return transcript.messages.find((message) => message.id === messageId);
}

function pinView(
  pin: typeof agentContextPins.$inferSelect,
  transcript: ReturnType<typeof normalizeAgentTranscript>,
): ContextPinView {
  const message = messageById(transcript, pin.messageId);
  return {
    id: pin.id,
    projectId: pin.projectId,
    sessionId: pin.sessionId,
    episodeId: pin.episodeId,
    messageId: pin.messageId,
    enabled: pin.enabled,
    order: pin.order,
    createdAt: pin.createdAt,
    updatedAt: pin.updatedAt,
    message: message ? { state: "available", content: message.content } : { state: "unavailable" },
  };
}

function pinChange(projectId: string, pinId?: string) {
  return [projectChange("agent_history", { projectId, ...(pinId ? { objectId: pinId } : {}) })];
}

/**
 * Pins only transcript messages which still exist at write time. A repeated call restores the
 * same durable pin (and applies an explicitly supplied order), rather than creating a duplicate.
 */
export function pinContextMessage(
  db: MarkArtLandDb,
  context: OperationContext,
  input: PinContextMessageInput,
): DomainResult<ContextPinView> {
  const scope = resolveScope(db, context, input);
  if (isDomainFailure(scope)) return scope;
  const messageId = requiredId(input.messageId, "messageId");
  if (typeof messageId !== "string") return messageId;
  if (input.order !== undefined && !validOrder(input.order)) {
    return domainFailure("invalid_input", "order must be a non-negative integer");
  }
  const message = messageById(scope.transcript, messageId);
  if (!message) return domainFailure("not_found", "Transcript message not found");
  const current = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
        eq(agentContextPins.messageId, messageId),
      ),
    )
    .get();
  if (current) {
    const nextOrder = input.order ?? current.order;
    const unchanged = current.enabled && nextOrder === current.order;
    const updatedAt = unchanged ? current.updatedAt : now();
    if (!unchanged) {
      db.update(agentContextPins)
        .set({ enabled: true, order: nextOrder, updatedAt })
        .where(eq(agentContextPins.id, current.id))
        .run();
    }
    const value = { ...current, enabled: true, order: nextOrder, updatedAt };
    return domainSuccess(
      pinView(value, scope.transcript),
      unchanged ? [] : pinChange(scope.projectId, current.id),
      {
        reused: unchanged,
      },
    );
  }
  const timestamp = now();
  const row = {
    id: newId("pin"),
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    episodeId: scope.episodeId,
    messageId,
    enabled: true,
    order: input.order ?? 0,
    snapshot: message.content,
    contentHash: createHash("sha256").update(message.content, "utf8").digest("hex"),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(agentContextPins).values(row).run();
  return domainSuccess(pinView(row, scope.transcript), pinChange(scope.projectId, row.id));
}

export function listContextPins(
  db: MarkArtLandDb,
  context: OperationContext,
  scopeInput: ContextPinScope,
): DomainResult<ContextPinView[]> {
  const scope = resolveScope(db, context, scopeInput);
  if (isDomainFailure(scope)) return scope;
  const rows = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
      ),
    )
    .orderBy(asc(agentContextPins.order), asc(agentContextPins.createdAt), asc(agentContextPins.id))
    .all();
  return domainSuccess(rows.map((row) => pinView(row, scope.transcript)));
}

export function updateContextPin(
  db: MarkArtLandDb,
  context: OperationContext,
  pinId: string,
  patch: UpdateContextPinInput,
): DomainResult<ContextPinView> {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const id = requiredId(pinId, "pinId");
  if (typeof id !== "string") return id;
  if (patch.enabled === undefined && patch.order === undefined) {
    return domainFailure("invalid_input", "enabled or order is required");
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return domainFailure("invalid_input", "enabled must be a boolean");
  }
  if (patch.order !== undefined && !validOrder(patch.order)) {
    return domainFailure("invalid_input", "order must be a non-negative integer");
  }
  const current = db
    .select()
    .from(agentContextPins)
    .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
    .get();
  if (!current) return domainFailure("not_found", "Context pin not found");
  const scope = resolveScope(db, context, {
    sessionId: current.sessionId,
    ...(current.episodeId ? { episodeId: current.episodeId } : {}),
  });
  if (isDomainFailure(scope)) return scope;
  const enabled = patch.enabled ?? current.enabled;
  const order = patch.order ?? current.order;
  const unchanged = enabled === current.enabled && order === current.order;
  const updatedAt = unchanged ? current.updatedAt : now();
  if (!unchanged) {
    db.update(agentContextPins)
      .set({ enabled, order, updatedAt })
      .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
      .run();
  }
  return domainSuccess(
    pinView({ ...current, enabled, order, updatedAt }, scope.transcript),
    unchanged ? [] : pinChange(projectId, id),
    { reused: unchanged },
  );
}

/** Disabling is the reversible, idempotent unpin operation; hard deletion is separate. */
export function unpinContextMessage(
  db: MarkArtLandDb,
  context: OperationContext,
  scopeInput: ContextPinScope & { messageId: string },
): DomainResult<{ disabled: boolean; id?: string }> {
  const scope = resolveScope(db, context, scopeInput);
  if (isDomainFailure(scope)) return scope;
  const messageId = requiredId(scopeInput.messageId, "messageId");
  if (typeof messageId !== "string") return messageId;
  const current = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
        eq(agentContextPins.messageId, messageId),
      ),
    )
    .get();
  if (!current) return domainSuccess({ disabled: true }, [], { reused: true });
  if (!current.enabled)
    return domainSuccess({ disabled: true, id: current.id }, [], { reused: true });
  db.update(agentContextPins)
    .set({ enabled: false, updatedAt: now() })
    .where(eq(agentContextPins.id, current.id))
    .run();
  return domainSuccess({ disabled: true, id: current.id }, pinChange(scope.projectId, current.id));
}

/** Hard deletion is immediately observable by every subsequent list/read in this owner. */
export function deleteContextPin(
  db: MarkArtLandDb,
  context: OperationContext,
  pinId: string,
): DomainResult<{ deleted: boolean; id: string }> {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const id = requiredId(pinId, "pinId");
  if (typeof id !== "string") return id;
  const deleted = db
    .delete(agentContextPins)
    .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
    .run().changes;
  return domainSuccess({ deleted: deleted > 0, id }, deleted > 0 ? pinChange(projectId, id) : [], {
    reused: deleted === 0,
  });
}
