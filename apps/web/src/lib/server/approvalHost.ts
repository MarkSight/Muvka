import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ApprovalSessionEvent,
  type ToolApprovalContext,
  type ToolApprovalCredential,
  createToolApprovalCredential,
} from "@markartland/agent";
import {
  type MarkArtLandDb,
  aggregateApprovalEvents,
  approvalEvents,
  dataPath,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";

const APPROVAL_TTL_MS = 5 * 60 * 1000;
type ApprovalEventDb = Pick<MarkArtLandDb, "select" | "insert">;

export class ApprovalDecisionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "ApprovalDecisionError";
  }
}

export function getApprovalSigningSecret(): string {
  if (process.env.VITEST) return "markartland-test-approval-signing-secret";
  const path = dataPath("security", "approval-signing.key");
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("approval_signing_key_unreadable");
    }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dirname(path), 0o700);
  const secret = randomBytes(32).toString("base64url");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, secret, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return secret;
}

export function createApprovalContext(db: MarkArtLandDb): ToolApprovalContext {
  return {
    hmacSecret: getApprovalSigningSecret(),
    request: async (input) => createApprovalRequest(db, input),
  };
}

function createApprovalRequest(
  db: MarkArtLandDb,
  input: Parameters<NonNullable<ToolApprovalContext["request"]>>[0],
): ApprovalSessionEvent {
  const existing = db
    .select()
    .from(approvalEvents)
    .where(
      and(
        eq(approvalEvents.projectId, input.projectId),
        eq(approvalEvents.sessionId, input.sessionId),
        eq(approvalEvents.turnId, input.turnId),
        eq(approvalEvents.toolCallId, input.toolCallId),
        eq(approvalEvents.status, "requested"),
      ),
    )
    .get();
  if (existing) return approvalEvent(existing);

  const createdAt = now();
  const expiresAt = createdAt + APPROVAL_TTL_MS;
  const requestId = newId("apr");
  const signature = createHmac("sha256", getApprovalSigningSecret())
    .update(
      JSON.stringify({
        requestId,
        ...input,
        toolArgs: undefined,
        expiresAt,
      }),
    )
    .digest("hex");
  const row = {
    id: newId("ape"),
    requestId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    toolArgsHash: input.toolArgsHash,
    status: "requested",
    expiresAt,
    policyVersion: input.policyVersion,
    signature,
    actor: "system",
    reason: "dangerous_tool_requires_user_approval",
    createdAt,
  } as const;
  db.insert(approvalEvents).values(row).run();
  return approvalEvent(row);
}

export function decideApproval(
  db: MarkArtLandDb,
  requestId: string,
  projectId: string,
  decision: "approved" | "denied",
  actorId: string,
): ToolApprovalCredential {
  // The aggregate check and terminal decision must share one SQLite
  // transaction. Otherwise two concurrent approval clicks can both observe
  // `requested` and both authorize the same tool call.
  let expired = false;
  const credential = db.transaction((tx) => {
    const events = tx
      .select()
      .from(approvalEvents)
      .where(eq(approvalEvents.requestId, requestId))
      .all();
    const currentTime = now();
    const aggregate = aggregateApprovalEvents(events, { now: currentTime });
    const requested = events.find((event) => event.status === "requested");
    if (!requested) throw new ApprovalDecisionError("approval_not_found", 404);
    if (requested.projectId !== projectId) {
      throw new ApprovalDecisionError("approval_project_mismatch", 403);
    }
    if (requested.expiresAt <= currentTime) {
      appendTerminalEvent(tx, requested, "expired", "policy", "approval_expired");
      expired = true;
      return null;
    }
    if (aggregate.status !== "requested") {
      throw new ApprovalDecisionError(`approval_${aggregate.status}`, 409);
    }
    const credential = createToolApprovalCredential(
      {
        requestId,
        status: decision,
        projectId: requested.projectId,
        sessionId: requested.sessionId,
        turnId: requested.turnId,
        toolCallId: requested.toolCallId,
        toolName: requested.toolName,
        toolArgsHash: requested.toolArgsHash,
        expiresAt: new Date(requested.expiresAt).toISOString(),
        policyVersion: requested.policyVersion,
      },
      getApprovalSigningSecret(),
    );
    tx.insert(approvalEvents)
      .values({
        ...eventFields(requested),
        id: newId("ape"),
        status: decision,
        signature: credential.signature,
        actor: "user",
        reason: `${decision}_by_authenticated_user:${actorId}`,
        createdAt: currentTime,
      })
      .run();
    return credential;
  });
  if (expired || !credential) throw new ApprovalDecisionError("approval_expired", 409);
  return credential;
}

export function consumeApproval(db: MarkArtLandDb, credential: ToolApprovalCredential): void {
  const requested = db
    .select()
    .from(approvalEvents)
    .where(eq(approvalEvents.requestId, credential.requestId))
    .get();
  if (!requested) return;
  appendTerminalEvent(db, requested, "invalidated", "policy", "approval_consumed");
}

function appendTerminalEvent(
  db: ApprovalEventDb,
  requested: typeof approvalEvents.$inferSelect,
  status: "expired" | "invalidated",
  actor: "policy" | "system",
  reason: string,
): void {
  const credential = createToolApprovalCredential(
    {
      requestId: requested.requestId,
      status,
      projectId: requested.projectId,
      sessionId: requested.sessionId,
      turnId: requested.turnId,
      toolCallId: requested.toolCallId,
      toolName: requested.toolName,
      toolArgsHash: requested.toolArgsHash,
      expiresAt: new Date(requested.expiresAt).toISOString(),
      policyVersion: requested.policyVersion,
    },
    getApprovalSigningSecret(),
  );
  db.insert(approvalEvents)
    .values({
      ...eventFields(requested),
      id: newId("ape"),
      status,
      signature: credential.signature,
      actor,
      reason,
      createdAt: now(),
    })
    .onConflictDoNothing()
    .run();
}

function eventFields(row: typeof approvalEvents.$inferSelect) {
  return {
    requestId: row.requestId,
    projectId: row.projectId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    toolArgsHash: row.toolArgsHash,
    expiresAt: row.expiresAt,
    policyVersion: row.policyVersion,
  };
}

function approvalEvent(row: typeof approvalEvents.$inferSelect): ApprovalSessionEvent {
  return {
    requestId: row.requestId,
    status: row.status as ApprovalSessionEvent["status"],
    projectId: row.projectId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    expiresAt: new Date(row.expiresAt).toISOString(),
    reason: row.reason ?? undefined,
  };
}
