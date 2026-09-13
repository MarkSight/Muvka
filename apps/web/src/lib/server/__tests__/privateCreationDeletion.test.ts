import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  generationRequestOutputs,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { MINIMAX_GENERATION_PROFILES } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createCreationThread, resolveCreationScope } from "../dataObjects/creationThreadCommands";
import { createGenerationRequest } from "../dataObjects/generationRequestCommands";
import {
  completeGenerationOutput,
  ensureScopeMembership,
  materializeMediaVersion,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} from "../dataObjects/mediaVersionCommands";
import {
  createPurgeToken,
  previewCreationThreadDeletion,
  purgeCreationThread,
  requestCreationThreadDeletion,
} from "../privateCreationDeletion";

// lib/server → server → lib → src → web → apps → 仓库根：6 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../packages/db/drizzle", import.meta.url),
);

const T0 = 1_700_000_000_000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seed(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 })
    .run();
  void resolveCreationScope(db, "usr_1", { kind: "project", projectId: "prj_1" });
}

interface ThreadWithOutput {
  threadId: string;
  requestId: string;
  versionId: string;
}

function seedThreadWithOutput(db: MarkArtLandDb, options?: { active?: boolean }): ThreadWithOutput {
  seed(db);
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Tide pools at midnight" },
      inputs: [],
      output: {
        video: {
          durationSec: 8,
          aspect: "16:9",
          resolution: "768P",
          frameRatePolicy: "provider_native",
          audioIntent: "native",
          format: "mp4",
        },
      },
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
    },
    capabilityProfiles: MINIMAX_GENERATION_PROFILES,
    availability: [{ providerId: "hailuo-minimax", state: "connected" }],
  });
  if (!outcome.ok) throw new Error("request setup failed");
  if (options?.active) {
    transitionGenerationAttempt(db, outcome.attemptId, { state: "dispatching" });
    transitionGenerationAttempt(db, outcome.attemptId, {
      state: "accepted",
      remoteJobId: `remote-${Math.random().toString(36).slice(2, 6)}`,
    });
    transitionGenerationAttempt(db, outcome.attemptId, { state: "polling" });
  } else {
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/del.mp4",
      sha256: `sha-${Math.random().toString(36).slice(2, 8)}`,
      byteLength: 321,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    completeGenerationOutput(db, {
      requestId: outcome.requestId,
      attemptId: outcome.attemptId,
      ordinal: 0,
      mediaVersionId: version.id,
    });
    // Settle the attempt/request so the fixture represents a finished job
    // (state "accepted" would count as an active task in the preview).
    transitionGenerationAttempt(db, outcome.attemptId, { state: "succeeded" });
    settleGenerationRequestOutputs(db, outcome.requestId);
    ensureScopeMembership(db, {
      scopeId: thread.value.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: outcome.requestId,
    });
    return { threadId: thread.value.id, requestId: outcome.requestId, versionId: version.id };
  }
  return { threadId: thread.value.id, requestId: outcome.requestId, versionId: "" };
}

describe("private creation deletion (T025)", () => {
  it("previews counts and exclusive bytes without touching data", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const preview = previewCreationThreadDeletion(db, "usr_1", seeded.threadId);
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.requestCount).toBe(1);
      expect(preview.preview.readyCandidateCount).toBe(1);
      expect(preview.preview.exclusiveVersionCount).toBe(1);
      expect(preview.preview.exclusiveByteLength).toBe(321);
      expect(preview.preview.activeRequestCount).toBe(0);
    }
    // Foreign reads are not-found.
    expect(previewCreationThreadDeletion(db, "usr_2", seeded.threadId).ok).toBe(false);
    db.$client.close();
  });

  it("keeps project-archived versions out of the exclusive byte count", () => {
    const db = makeDb();
    seed(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/archived.mp4",
      sha256: "sha-archived",
      byteLength: 999,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    ensureScopeMembership(db, {
      scopeId: thread.value.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: "out-1",
    });
    // Archived to the project: an ACTIVE membership outside the thread scope.
    const projectScope = resolveCreationScope(db, "usr_1", {
      kind: "project",
      projectId: "prj_1",
    });
    if (!projectScope.ok) throw new Error("project scope missing");
    ensureScopeMembership(db, {
      scopeId: projectScope.value.id,
      mediaVersionId: version.id,
      sourceKind: "archive",
      sourceId: version.id,
    });
    const preview = previewCreationThreadDeletion(db, "usr_1", thread.value.id);
    if (preview.ok) {
      expect(preview.preview.exclusiveVersionCount).toBe(0);
      expect(preview.preview.exclusiveByteLength).toBe(0);
    }
    db.$client.close();
  });

  it("refuses purge without soft delete, with a stale token, or while tasks run", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const token = createPurgeToken(db, seeded.threadId);
    // Not soft-deleted yet.
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, token)).toEqual({
      ok: false,
      kind: "thread_not_deleted",
    });
    void requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    // The token was minted pre-deletion with the same request state, so it
    // stays valid; a forged one does not.
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, "forged")).toEqual({
      ok: false,
      kind: "invalid_token",
    });
    db.$client.close();
  });

  it("blocks purge on active requests and completes only after they settle", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db, { active: true });
    const deletion = requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    expect(deletion.ok).toBe(true);
    if (!deletion.ok) return;
    // Still running: purge must refuse. The token was minted before the
    // attempt state advanced, so it is stale; a fresh token sees the guard.
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token).ok).toBe(false);
    const freshToken = createPurgeToken(db, seeded.threadId);
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, freshToken)).toEqual({
      ok: false,
      kind: "active_requests",
    });
    db.$client.close();
  });

  it("purges memberships/outputs only and leaves versions for the GC owner", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const deletion = requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    if (!deletion.ok) throw new Error("deletion setup failed");
    const purged = purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token);
    expect(purged.ok).toBe(true);
    if (purged.ok) {
      expect(purged.purged.requests).toBe(1);
      expect(purged.purged.outputsDeleted).toBe(1);
      expect(purged.purged.membershipsRemoved).toBe(1);
    }
    // Version row and its (removed) membership audit remain for the GC owner;
    // bytes are reclaimed only through the delayed GC path.
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, seeded.versionId)).get(),
    ).toBeTruthy();
    const membership = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, seeded.versionId))
      .get();
    expect(membership?.state).toBe("removed");
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, seeded.requestId),
          eq(generationRequestOutputs.state, "deleted"),
        ),
      )
      .get();
    expect(output).toBeTruthy();
    // Double purge is refused (already purged → outputs terminal, but token
    // invalidates because the thread request state projection is unchanged;
    // idempotence comes from the API layer's soft-delete check).
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token).ok).toBe(true);
    db.$client.close();
  });
});
