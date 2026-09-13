import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  generationAttempts,
  generationEvents,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  runMigrations,
  users,
} from "@markartland/db";
import { MINIMAX_GENERATION_PROFILES } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createCreationThread } from "../creationThreadCommands";
import { createGenerationRequest } from "../generationRequestCommands";
import {
  completeGenerationOutput,
  ensureScopeMembership,
  failGenerationOutput,
  materializeMediaVersion,
  removeScopeMembership,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} from "../mediaVersionCommands";

// __tests__/ → dataObjects → server → lib → src → web → apps → 仓库根：7 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../../packages/db/drizzle", import.meta.url),
);

const T0 = 1_700_000_000_000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seedUser(db: MarkArtLandDb): void {
  db.insert(users)
    .values({ id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 })
    .run();
}

function seedVersion(
  db: MarkArtLandDb,
  id: string,
  overrides: Partial<typeof mediaAssetVersions.$inferInsert> = {},
): void {
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: "usr_1",
      dataRef: `videos/${id}.mp4`,
      sha256: `sha-${id}`,
      byteLength: 100,
      mediaKind: "video",
      mediaType: "video/mp4",
      createdAt: T0,
      ...overrides,
    })
    .run();
}

function seedReadyRequest(db: MarkArtLandDb): {
  requestId: string;
  attemptId: string;
} {
  seedUser(db);
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Neon koi swimming through clouds" },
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
  if (!outcome.ok) throw new Error(`request setup failed: ${JSON.stringify(outcome)}`);
  transitionGenerationAttempt(db, outcome.attemptId, { state: "dispatching" });
  return { requestId: outcome.requestId, attemptId: outcome.attemptId };
}

describe("media version materialization (T023)", () => {
  it("creates an immutable version once and deduplicates identical payloads", () => {
    const db = makeDb();
    seedUser(db);
    const first = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/a.mp4",
      sha256: "sha-same",
      byteLength: 42,
      mediaKind: "video",
      mediaType: "video/mp4",
      durationMs: 8000,
    });
    const second = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/copy.mp4",
      sha256: "sha-same",
      byteLength: 42,
      mediaKind: "video",
      mediaType: "video/mp4",
      durationMs: 8000,
    });
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.id).toBe(first.id);
    const count = db.select().from(mediaAssetVersions).all();
    expect(count).toHaveLength(1);
    // The duplicate data ref was NOT written over the original (immutable).
    const row = db
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, first.id))
      .get();
    expect(row?.dataRef).toBe("videos/a.mp4");
    db.$client.close();
  });

  it("walks the candidate state machine and emits candidate events", () => {
    const db = makeDb();
    const { requestId, attemptId } = seedReadyRequest(db);
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/out.mp4",
      sha256: "sha-out",
      byteLength: 500,
      mediaKind: "video",
      mediaType: "video/mp4",
      durationMs: 8000,
    });
    const done = completeGenerationOutput(db, {
      requestId,
      attemptId,
      ordinal: 0,
      mediaVersionId: version.id,
      hasNativeAudio: true,
    });
    expect(done.ok).toBe(true);
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, requestId))
      .get();
    expect(output?.state).toBe("ready");
    expect(output?.mediaVersionId).toBe(version.id);
    expect(output?.hasNativeAudio).toBe(true);
    const events = db
      .select()
      .from(generationEvents)
      .where(eq(generationEvents.requestId, requestId))
      .all();
    expect(events.map((event) => event.type)).toContain("candidate");
    // Terminal outputs reject re-materialization.
    const again = completeGenerationOutput(db, {
      requestId,
      attemptId,
      ordinal: 0,
      mediaVersionId: version.id,
    });
    expect(again).toEqual({ ok: false, kind: "output_terminal" });
    db.$client.close();
  });

  it("keeps partial failures independent and settles the request aggregate", () => {
    const db = makeDb();
    const { requestId, attemptId } = seedReadyRequest(db);
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/partial.mp4",
      sha256: "sha-partial",
      byteLength: 5,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    // Fabricate a second slot on the same attempt for the partial case.
    db.insert(generationRequestOutputs)
      .values({
        id: "gout_extra",
        requestId,
        attemptId,
        ordinal: 1,
        mediaKind: "video",
        createdAt: T0,
        updatedAt: T0,
      })
      .run();
    expect(
      completeGenerationOutput(db, { requestId, attemptId, ordinal: 0, mediaVersionId: version.id })
        .ok,
    ).toBe(true);
    const failed = failGenerationOutput(db, {
      requestId,
      attemptId,
      ordinal: 1,
      reason: "materialization failed",
    });
    expect(failed.ok).toBe(true);
    const settle = settleGenerationRequestOutputs(db, requestId);
    expect(settle).toEqual({ succeeded: 1, failed: 1, total: 2 });
    const request = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, requestId))
      .get();
    expect(request?.state).toBe("partially_succeeded");
    db.$client.close();
  });

  it("maps dispatch lifecycle states onto attempts and the request", () => {
    const db = makeDb();
    const { requestId, attemptId } = seedReadyRequest(db);
    expect(
      transitionGenerationAttempt(db, attemptId, {
        state: "accepted",
        remoteJobId: "remote-1",
        billingReference: "bill-1",
      }),
    ).toEqual({ ok: true });
    const accepted = db
      .select()
      .from(generationAttempts)
      .where(eq(generationAttempts.id, attemptId))
      .get();
    expect(accepted?.state).toBe("accepted");
    expect(accepted?.remoteJobId).toBe("remote-1");
    expect(
      db.select().from(generationRequests).where(eq(generationRequests.id, requestId)).get()?.state,
    ).toBe("queued");
    expect(transitionGenerationAttempt(db, attemptId, { state: "polling" })).toEqual({ ok: true });
    expect(
      db.select().from(generationRequests).where(eq(generationRequests.id, requestId)).get()?.state,
    ).toBe("running");
    // Duplicate remote job ids across attempts are impossible (unique index).
    db.$client.close();
  });

  it("keeps memberships idempotent and removal non-destructive", () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const scopeId = thread.value.scopeId;
    seedVersion(db, "mv_member");
    const first = ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: "mv_member",
      sourceKind: "generation_output",
      sourceId: "gout_1",
    });
    const second = ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: "mv_member",
      sourceKind: "generation_output",
      sourceId: "gout_1",
    });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.reused).toBe(false);
      expect(second.reused).toBe(true);
      expect(second.membershipId).toBe(first.membershipId);
    }
    const removed = removeScopeMembership(db, { scopeId, mediaVersionId: "mv_member" });
    expect(removed).toEqual({ ok: true, removed: true });
    // Version row survives membership removal (D-015).
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, "mv_member")).get(),
    ).toBeTruthy();
    const reactivated = ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: "mv_member",
      sourceKind: "generation_output",
      sourceId: "gout_2",
    });
    expect(reactivated.ok).toBe(true);
    if (reactivated.ok) expect(reactivated.membershipId).toBe(first.ok ? first.membershipId : "");
    db.$client.close();
  });
});
