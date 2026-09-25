import { createHash } from "node:crypto";
import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";

import { now } from "@markartland/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  getCreationThreadForUser,
  softDeleteCreationThread,
} from "./dataObjects/creationThreadCommands.js";
import { appendGenerationEvent } from "./dataObjects/generationRequestCommands.js";

/**
 * Private creation deletion flow (首页会话式生成与项目选择 D-015, T025).
 *
 * Deleting a thread HIDES it; it never destroys shared payloads:
 * - preview counts requests, ready candidates, memberships, the bytes that
 *   would become GC-eligible (exclusive to this thread) and active tasks;
 * - purge requires a preview token, refuses while tasks are still active and
 *   only removes memberships / marks outputs deleted — version rows become
 *   GC candidates for the delayed GC owner (T010), which alone hands bytes to
 *   the Data Root after the retention period;
 * - versions archived to projects keep their project membership and are
 *   therefore never exclusive.
 */

export interface CreationThreadDeletionPreview {
  threadId: string;
  requestCount: number;
  readyCandidateCount: number;
  membershipCount: number;
  /** Versions referenced ONLY through this thread → GC-eligible after purge. */
  exclusiveVersionCount: number;
  exclusiveByteLength: number;
  activeRequestCount: number;
  activeTaskCount: number;
}

export function previewCreationThreadDeletion(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): { ok: true; preview: CreationThreadDeletionPreview } | { ok: false; kind: "not_found" } {
  const thread = getCreationThreadForUser(db, userId, threadId);
  if (!thread.ok) return { ok: false, kind: "not_found" };
  const requests = db
    .select({ id: generationRequests.id, state: generationRequests.state })
    .from(generationRequests)
    .where(eq(generationRequests.threadId, threadId))
    .all();
  const requestIds = requests.map((row) => row.id);
  const outputs = requestIds.length
    ? db
        .select({
          id: generationRequestOutputs.id,
          mediaVersionId: generationRequestOutputs.mediaVersionId,
          state: generationRequestOutputs.state,
        })
        .from(generationRequestOutputs)
        .where(inArray(generationRequestOutputs.requestId, requestIds))
        .all()
    : [];
  const versionIds = [
    ...new Set(
      outputs.map((row) => row.mediaVersionId).filter((id): id is string => typeof id === "string"),
    ),
  ];
  const versions = versionIds.length
    ? db.select().from(mediaAssetVersions).where(inArray(mediaAssetVersions.id, versionIds)).all()
    : [];
  // A version is exclusive when NO active membership outside this thread's
  // scope and NO other request reference keep it alive.
  const threadScopeId = db
    .select({ scopeId: creationScopes.id })
    .from(creationScopes)
    .where(eq(creationScopes.id, thread.value.scopeId))
    .get()?.scopeId;
  let exclusiveVersionCount = 0;
  let exclusiveByteLength = 0;
  for (const version of versions) {
    const foreignMemberships = db
      .select({ id: mediaAssetMemberships.id })
      .from(mediaAssetMemberships)
      .where(
        and(
          eq(mediaAssetMemberships.mediaVersionId, version.id),
          eq(mediaAssetMemberships.state, "active"),
          threadScopeId ? sql`${mediaAssetMemberships.scopeId} <> ${threadScopeId}` : sql`1 = 1`,
        ),
      )
      .get();
    if (foreignMemberships) continue;
    const inputReference = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM generation_request_inputs i
         JOIN generation_requests r ON r.id = i.request_id
         WHERE i.media_version_id = ? AND r.thread_id <> ?`,
      )
      .get(version.id, threadId) as { count: number };
    if (inputReference.count > 0) continue;
    const otherRequestOutputs = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM generation_request_outputs o
          JOIN generation_requests r ON r.id = o.request_id
          WHERE o.media_version_id = ? AND r.thread_id <> ? AND o.state != 'deleted'`,
      )
      .get(version.id, threadId) as { count: number };
    if (otherRequestOutputs.count > 0) continue;
    exclusiveVersionCount++;
    exclusiveByteLength += version.byteLength;
  }
  const activeRequestCount = requests.filter((row) =>
    ["accepted", "queued", "running"].includes(row.state),
  ).length;
  return {
    ok: true,
    preview: {
      threadId,
      requestCount: requests.length,
      readyCandidateCount: outputs.filter((row) => row.state === "ready").length,
      membershipCount: versionIds.length,
      exclusiveVersionCount,
      exclusiveByteLength,
      activeRequestCount,
      // TaskCenter tasks are tracked by their own owner; the request rows are
      // the recovery truth for creation-home, so active tasks mirror them.
      activeTaskCount: activeRequestCount,
    },
  };
}

/**
 * Durable-ish purge token: HMAC over thread + request state so a token issued
 * before a state change fails validation. Secret comes from the runtime token
 * env (falling back to a process-lifetime random) — a restart invalidates
 * pending tokens, which is acceptable for a destructive confirmation.
 */
function purgeSecret(): string {
  return process.env.MARKARTLAND_RUNTIME_TOKEN || `in-process-${process.pid}`;
}

export function createPurgeToken(db: MarkArtLandDb, threadId: string): string {
  const requestState = db.$client
    .prepare("SELECT group_concat(state) AS states FROM generation_requests WHERE thread_id = ?")
    .get(threadId) as { states: string | null };
  const payload = `${threadId}|${requestState.states ?? ""}`;
  return createHash("sha256").update(`${payload}|${purgeSecret()}`).digest("hex").slice(0, 32);
}

function validatePurgeToken(db: MarkArtLandDb, threadId: string, token: string): boolean {
  return token.length > 0 && token === createPurgeToken(db, threadId);
}

export type PurgeCreationThreadResult =
  | {
      ok: true;
      purged: {
        requests: number;
        outputsDeleted: number;
        membershipsRemoved: number;
        versionsLeftToGc: number;
      };
    }
  | {
      ok: false;
      kind: "not_found" | "invalid_token" | "active_requests" | "thread_not_deleted";
    };

/**
 * Purge after soft delete + confirmation: cancel-marked requests stay
 * cancelled, ready outputs become deleted (freeing their version from this
 * thread), memberships go away. Bytes are reclaimed by the GC owner later.
 */
export function purgeCreationThread(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  token: string,
): PurgeCreationThreadResult {
  // Purge operates on a soft-deleted thread: the ordinary read would hide it.
  const thread = getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
  if (!thread.ok) return { ok: false, kind: "not_found" };
  if (thread.value.deletedAt === 0) return { ok: false, kind: "thread_not_deleted" };
  if (!validatePurgeToken(db, threadId, token)) return { ok: false, kind: "invalid_token" };
  const requests = db
    .select({ id: generationRequests.id, state: generationRequests.state })
    .from(generationRequests)
    .where(eq(generationRequests.threadId, threadId))
    .all();
  const active = requests.filter((row) => ["accepted", "queued", "running"].includes(row.state));
  if (active.length > 0) return { ok: false, kind: "active_requests" };
  const requestIds = requests.map((row) => row.id);
  if (requestIds.length === 0) {
    return {
      ok: true,
      purged: { requests: 0, outputsDeleted: 0, membershipsRemoved: 0, versionsLeftToGc: 0 },
    };
  }
  const outputs = db
    .select({
      id: generationRequestOutputs.id,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
      state: generationRequestOutputs.state,
    })
    .from(generationRequestOutputs)
    .where(inArray(generationRequestOutputs.requestId, requestIds))
    .all();
  const versionIds = [
    ...new Set(
      outputs.map((row) => row.mediaVersionId).filter((id): id is string => typeof id === "string"),
    ),
  ];
  const timestamp = now();
  db.transaction((tx) => {
    for (const output of outputs) {
      if (output.state !== "deleted" && output.state !== "ready") continue;
      tx.update(generationRequestOutputs)
        .set({ state: "deleted", updatedAt: timestamp })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
    }
    // Memberships live on the thread's scope; removing visibility is not byte
    // deletion — GC decides after the retention period.
    tx.update(mediaAssetMemberships)
      .set({ state: "removed", removedAt: timestamp })
      .where(
        and(
          eq(mediaAssetMemberships.scopeId, thread.value.scopeId),
          versionIds.length
            ? inArray(mediaAssetMemberships.mediaVersionId, versionIds)
            : sql`1 = 0`,
        ),
      )
      .run();
    for (const requestId of requestIds) {
      appendGenerationEvent(tx, requestId, "purged", { threadId });
    }
  });
  return {
    ok: true,
    purged: {
      requests: requests.length,
      outputsDeleted: outputs.filter((row) => row.state === "ready").length,
      membershipsRemoved: versionIds.length,
      versionsLeftToGc: versionIds.length,
    },
  };
}

export type DeleteGenerationOutputResult =
  | { ok: true }
  | { ok: false; kind: "not_found" | "already_deleted" | "not_deletable" };

/**
 * Permanent single-candidate delete (2026-09-25): the corner delete button on
 * a candidate card, distinct from thread-level purge above. Marks one output
 * `deleted` — the same terminal state `purgeCreationThread` already uses —
 * so there is no undelete path in the UI; the underlying bytes are reclaimed
 * later by the GC owner once nothing else references the version, same as
 * every other route to that state (D-015: never delete bytes synchronously
 * from a request handler).
 */
export function deleteGenerationOutput(
  db: MarkArtLandDb,
  userId: string,
  outputId: string,
): DeleteGenerationOutputResult {
  const output = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      state: generationRequestOutputs.state,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.id, outputId))
    .get();
  if (!output) return { ok: false, kind: "not_found" };

  const request = db
    .select({ threadId: generationRequests.threadId })
    .from(generationRequests)
    .where(eq(generationRequests.id, output.requestId))
    .get();
  if (!request) return { ok: false, kind: "not_found" };

  // Ownership flows through the thread's scope, same visibility rule as every
  // other creation-home read (private scope owner, or the project's owner).
  const thread = getCreationThreadForUser(db, userId, request.threadId);
  if (!thread.ok) return { ok: false, kind: "not_found" };

  if (output.state === "deleted") return { ok: false, kind: "already_deleted" };
  // A candidate still being generated has no result to delete yet — cancel is
  // a different, unbuilt concern; this route only removes finished output.
  if (output.state === "placeholder" || output.state === "materializing") {
    return { ok: false, kind: "not_deletable" };
  }

  db.transaction((tx) => {
    tx.update(generationRequestOutputs)
      .set({ state: "deleted", updatedAt: now() })
      .where(eq(generationRequestOutputs.id, outputId))
      .run();
    appendGenerationEvent(tx, output.requestId, "output_deleted", { outputId });
  });
  return { ok: true };
}

/** Convenience wrapper: soft delete + token in one step for the API route. */
export function requestCreationThreadDeletion(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): { ok: true; token: string } | { ok: false; kind: "not_found" } {
  const preview = previewCreationThreadDeletion(db, userId, threadId);
  if (!preview.ok) return { ok: false, kind: "not_found" };
  const deleted = softDeleteCreationThread(db, userId, threadId);
  if (!deleted.ok) return { ok: false, kind: "not_found" };
  return { ok: true, token: createPurgeToken(db, threadId) };
}
