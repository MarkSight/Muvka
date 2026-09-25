import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationAttempts,
  generationEvents,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { appendGenerationEvent } from "./generationRequestCommands.js";

/**
 * Media version materialization commands (首页会话式生成与项目选择
 * D-006/D-023/D-024/D-025, T023).
 *
 * The Data Root owns bytes: by the time these commands run, the payload is
 * already stored and a portable `dataRef` exists. This file owns the
 * immutable-version identity (hash dedup), the candidate/output state
 * machine (placeholder → materializing → ready/failed) and scope
 * memberships. It never overwrites an existing version and never deletes
 * bytes — deletion is the delayed GC owner's job (T010).
 */

export interface MaterializeMediaVersionInput {
  ownerUserId: string;
  /** Portable Data Root ref (never an absolute path, never a signed URL). */
  dataRef: string;
  sha256: string;
  byteLength: number;
  mediaKind: "image" | "video" | "audio";
  mediaType: string;
  /** Original upload file name (20260925 反馈: the @ menu shows the name). */
  displayName?: string | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  fps?: number | null;
  audioCodec?: string | null;
  audioSampleRateHz?: number | null;
  audioChannels?: number | null;
  createdAt?: number;
}

export interface MediaVersionRow {
  id: string;
  ownerUserId: string;
  dataRef: string;
  sha256: string;
  byteLength: number;
  mediaKind: string;
  mediaType: string;
  displayName: string | null;
  reused: boolean;
}

/**
 * Create the immutable version row, or return the existing identical version
 * (same owner + sha256 + byteLength + mediaType) without duplicating bytes.
 */
export function materializeMediaVersion(
  db: MarkArtLandDb,
  input: MaterializeMediaVersionInput,
): MediaVersionRow {
  const existing = db
    .select()
    .from(mediaAssetVersions)
    .where(
      and(
        eq(mediaAssetVersions.ownerUserId, input.ownerUserId),
        eq(mediaAssetVersions.sha256, input.sha256),
        eq(mediaAssetVersions.byteLength, input.byteLength),
        eq(mediaAssetVersions.mediaType, input.mediaType),
      ),
    )
    .get();
  if (existing) {
    return {
      id: existing.id,
      ownerUserId: existing.ownerUserId,
      dataRef: existing.dataRef,
      sha256: existing.sha256,
      byteLength: existing.byteLength,
      mediaKind: existing.mediaKind,
      mediaType: existing.mediaType,
      displayName: existing.displayName,
      reused: true,
    };
  }
  const id = newId("mdv");
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: input.ownerUserId,
      dataRef: input.dataRef,
      sha256: input.sha256,
      byteLength: input.byteLength,
      mediaKind: input.mediaKind,
      mediaType: input.mediaType,
      displayName: input.displayName ?? null,
      width: input.width ?? null,
      height: input.height ?? null,
      durationMs: input.durationMs ?? null,
      fps: input.fps ?? null,
      audioCodec: input.audioCodec ?? null,
      audioSampleRateHz: input.audioSampleRateHz ?? null,
      audioChannels: input.audioChannels ?? null,
      createdAt: input.createdAt ?? now(),
    })
    .run();
  return {
    id,
    ownerUserId: input.ownerUserId,
    dataRef: input.dataRef,
    sha256: input.sha256,
    byteLength: input.byteLength,
    mediaKind: input.mediaKind,
    mediaType: input.mediaType,
    displayName: input.displayName ?? null,
    reused: false,
  };
}

export type GenerationOutputResult =
  | {
      ok: true;
      outputId: string;
      mediaVersionId: string;
      reusedVersion: boolean;
    }
  | { ok: false; kind: "output_not_found" | "output_terminal" | "version_not_found" };

/** Persist the submission boundary before executing a slot's external job. */
export function claimGenerationOutput(
  db: MarkArtLandDb,
  input: { requestId: string; attemptId: string; ordinal: number },
): boolean {
  return (
    db
      .update(generationRequestOutputs)
      .set({ state: "materializing", updatedAt: now() })
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
          eq(generationRequestOutputs.state, "placeholder"),
        ),
      )
      .run().changes === 1
  );
}

/**
 * Materialize one candidate slot: placeholder → ready with its immutable
 * version. Late arrivals on cancelled requests stay materializable as
 * unselected candidates (D-025 lateResult) — the REQUEST state machine is
 * never rewritten here.
 */
export function completeGenerationOutput(
  db: MarkArtLandDb,
  input: {
    requestId: string;
    attemptId: string;
    ordinal: number;
    mediaVersionId: string;
    hasNativeAudio?: boolean;
    lateResult?: boolean;
  },
): GenerationOutputResult {
  return db.transaction(() => {
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
        ),
      )
      .get();
    if (!output) return { ok: false, kind: "output_not_found" };
    if (output.state === "ready" || output.state === "deleted") {
      return { ok: false, kind: "output_terminal" };
    }
    const version = db
      .select({ id: mediaAssetVersions.id })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    if (!version) return { ok: false, kind: "version_not_found" };
    const timestamp = now();
    db.transaction((tx) => {
      tx.update(generationRequestOutputs)
        .set({
          state: "ready",
          mediaVersionId: version.id,
          hasNativeAudio: input.hasNativeAudio ?? false,
          lateResult: input.lateResult ?? false,
          errorReason: null,
          readyAt: timestamp,
          updatedAt: timestamp,
        })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
      appendGenerationEvent(tx, input.requestId, "candidate", {
        outputId: output.id,
        ordinal: input.ordinal,
        mediaVersionId: version.id,
        ...(input.lateResult ? { lateResult: true } : {}),
      });
    });
    return { ok: true, outputId: output.id, mediaVersionId: version.id, reusedVersion: false };
  });
}

/** Mark one candidate slot failed; sibling outputs stay independent (D-006). */
export function failGenerationOutput(
  db: MarkArtLandDb,
  input: { requestId: string; attemptId: string; ordinal: number; reason: string },
): { ok: true } | { ok: false; kind: "output_not_found" | "output_terminal" } {
  return db.transaction(() => {
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
        ),
      )
      .get();
    if (!output) return { ok: false, kind: "output_not_found" };
    if (["ready", "deleted", "failed", "quarantined"].includes(output.state)) {
      return { ok: false, kind: "output_terminal" };
    }
    const timestamp = now();
    db.transaction((tx) => {
      tx.update(generationRequestOutputs)
        .set({ state: "failed", errorReason: input.reason.slice(0, 500), updatedAt: timestamp })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
      appendGenerationEvent(tx, input.requestId, "partial", {
        outputId: output.id,
        ordinal: input.ordinal,
        reason: input.reason.slice(0, 500),
      });
    });
    return { ok: true };
  });
}

/** Attempt state transitions driven by the worker (D-025). */
export type AttemptTransition =
  | { state: "dispatching" }
  | { state: "accepted"; remoteJobId: string; billingReference?: string }
  | { state: "acceptance_unknown" }
  | { state: "polling" }
  | { state: "succeeded" }
  | { state: "failed"; errorCode?: string; errorMessage?: string }
  | { state: "cancelled" };

const ATTEMPT_EVENT_BY_STATE: Record<string, string> = {
  dispatching: "dispatching",
  accepted: "queued",
  acceptance_unknown: "dispatching",
  polling: "running",
  succeeded: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

export function transitionGenerationAttempt(
  db: MarkArtLandDb,
  attemptId: string,
  transition: AttemptTransition,
): { ok: true } | { ok: false; kind: "attempt_not_found" | "attempt_terminal" } {
  return db.transaction(() => {
    const attempt = db
      .select()
      .from(generationAttempts)
      .where(eq(generationAttempts.id, attemptId))
      .get();
    if (!attempt) return { ok: false, kind: "attempt_not_found" };
    if (
      attempt.state === "succeeded" ||
      attempt.state === "failed" ||
      attempt.state === "cancelled"
    ) {
      return { ok: false, kind: "attempt_terminal" };
    }
    const timestamp = now();
    const updates: Partial<typeof generationAttempts.$inferInsert> = {
      state: transition.state,
      updatedAt: timestamp,
    };
    if (transition.state === "accepted") {
      updates.remoteJobId = transition.remoteJobId;
      updates.submittedAt = timestamp;
      if (transition.billingReference) updates.billingReference = transition.billingReference;
    }
    if (transition.state === "failed") {
      updates.errorCode = transition.errorCode ?? null;
      updates.errorMessage = (transition.errorMessage ?? "").slice(0, 500) || null;
    }
    if (
      transition.state === "succeeded" ||
      transition.state === "failed" ||
      transition.state === "cancelled"
    ) {
      updates.completedAt = timestamp;
    }
    db.transaction((tx) => {
      tx.update(generationAttempts).set(updates).where(eq(generationAttempts.id, attemptId)).run();
      if (transition.state === "cancelled") {
        // A queued task never invokes its worker. This owner also closes its
        // placeholders, preserving ready siblings and any later provider result.
        tx.update(generationRequestOutputs)
          .set({ state: "failed", errorReason: "Generation cancelled", updatedAt: timestamp })
          .where(
            and(
              eq(generationRequestOutputs.attemptId, attemptId),
              inArray(generationRequestOutputs.state, ["placeholder", "materializing"]),
            ),
          )
          .run();
      }
      const eventType = ATTEMPT_EVENT_BY_STATE[transition.state];
      if (eventType) {
        appendGenerationEvent(tx, attempt.requestId, eventType, {
          attemptId,
          state: transition.state,
          ...(transition.state === "accepted" ? { remoteJobId: transition.remoteJobId } : {}),
          ...("errorCode" in transition && transition.errorCode
            ? { errorCode: transition.errorCode }
            : {}),
        });
      }
    });
    // Request-level aggregation: reflect terminal attempt outcomes in the
    // request row; succeeded stays partial-aware via outputs (worker decides).
    if (transition.state === "failed" || transition.state === "cancelled") {
      db.update(generationRequests)
        .set({ state: transition.state, updatedAt: timestamp })
        .where(
          and(
            eq(generationRequests.id, attempt.requestId),
            sql`state NOT IN ('succeeded','partially_succeeded','failed','cancelled')`,
          ),
        )
        .run();
    }
    if (transition.state === "accepted") {
      db.update(generationRequests)
        .set({ state: "queued", updatedAt: timestamp })
        .where(and(eq(generationRequests.id, attempt.requestId), sql`state IN ('accepted')`))
        .run();
    }
    if (transition.state === "polling") {
      db.update(generationRequests)
        .set({ state: "running", updatedAt: timestamp })
        .where(
          and(eq(generationRequests.id, attempt.requestId), sql`state IN ('accepted','queued')`),
        )
        .run();
    }
    return { ok: true };
  });
}

/** Aggregate request terminal state from its outputs after an attempt ends. */
export function settleGenerationRequestOutputs(
  db: MarkArtLandDb,
  requestId: string,
): { succeeded: number; failed: number; total: number } {
  return db.transaction(() => {
    const rows = db
      .select({ state: generationRequestOutputs.state, count: sql<number>`count(*)` })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, requestId))
      .groupBy(generationRequestOutputs.state)
      .all();
    const byState = new Map(rows.map((row) => [row.state, row.count]));
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    const succeeded = byState.get("ready") ?? 0;
    const failed = (byState.get("failed") ?? 0) + (byState.get("quarantined") ?? 0);
    const request = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, requestId))
      .get();
    const unfinished = (byState.get("placeholder") ?? 0) + (byState.get("materializing") ?? 0);
    if (request && request.state !== "cancelled" && unfinished === 0) {
      const terminal =
        succeeded > 0 && failed > 0
          ? "partially_succeeded"
          : succeeded > 0
            ? "succeeded"
            : failed > 0
              ? "failed"
              : null;
      if (terminal) {
        db.update(generationRequests)
          .set({ state: terminal, updatedAt: now() })
          .where(
            sql`${generationRequests.id} = ${requestId} AND ${generationRequests.state} NOT IN ('cancelled')`,
          )
          .run();
        const eventType = terminal === "failed" ? "failed" : "completed";
        const delivered = db
          .select({ id: generationEvents.id })
          .from(generationEvents)
          .where(
            and(
              eq(generationEvents.requestId, requestId),
              eq(generationEvents.type, eventType),
              sql`json_extract(${generationEvents.payload}, '$.succeeded') = ${succeeded}`,
              sql`json_extract(${generationEvents.payload}, '$.failed') = ${failed}`,
              sql`json_extract(${generationEvents.payload}, '$.total') = ${total}`,
            ),
          )
          .get();
        if (!delivered)
          appendGenerationEvent(db, requestId, eventType, { succeeded, failed, total });
      }
    }
    return { succeeded, failed, total };
  });
}

export type MembershipResult =
  | { ok: true; membershipId: string; reused: boolean }
  | { ok: false; kind: "scope_not_found" | "version_not_found" };

/**
 * Idempotent active membership on the unique (scope, version) pair. Archiving
 * to a project therefore never copies bytes and never duplicates rows.
 */
export function ensureScopeMembership(
  db: MarkArtLandDb,
  input: {
    scopeId: string;
    mediaVersionId: string;
    sourceKind: string;
    sourceId: string;
  },
): MembershipResult {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(eq(creationScopes.id, input.scopeId))
    .get();
  if (!scope) return { ok: false, kind: "scope_not_found" };
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const existing = db
    .select()
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  const timestamp = now();
  if (existing) {
    if (existing.state === "active") {
      return { ok: true, membershipId: existing.id, reused: true };
    }
    db.update(mediaAssetMemberships)
      .set({
        state: "active",
        removedAt: null,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
      })
      .where(eq(mediaAssetMemberships.id, existing.id))
      .run();
    return { ok: true, membershipId: existing.id, reused: false };
  }
  const id = newId("mam");
  db.insert(mediaAssetMemberships)
    .values({
      id,
      scopeId: input.scopeId,
      mediaVersionId: input.mediaVersionId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      state: "active",
      createdAt: timestamp,
    })
    .run();
  return { ok: true, membershipId: id, reused: false };
}

/** Remove visibility (D-015): membership removal is not byte deletion. */
export function removeScopeMembership(
  db: MarkArtLandDb,
  input: { scopeId: string; mediaVersionId: string },
): { ok: true; removed: boolean } | { ok: false; kind: "membership_not_found" } {
  const existing = db
    .select()
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  if (!existing) return { ok: false, kind: "membership_not_found" };
  if (existing.state === "removed") return { ok: true, removed: false };
  const timestamp = now();
  db.update(mediaAssetMemberships)
    .set({ state: "removed", removedAt: timestamp })
    .where(eq(mediaAssetMemberships.id, existing.id))
    .run();
  return { ok: true, removed: true };
}

/** Derive the project scope id for the mediaCandidates scope projection. */
export function projectScopeIdForProject(db: MarkArtLandDb, projectId: string): string | null {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  return scope?.id ?? null;
}
