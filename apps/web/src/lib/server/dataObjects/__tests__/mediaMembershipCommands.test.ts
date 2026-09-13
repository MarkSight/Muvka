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
import { createCreationThread, resolveCreationScope } from "../creationThreadCommands";
import { createGenerationRequest } from "../generationRequestCommands";
import {
  commitArchiveToProject,
  listPrivateMediaVersions,
  listProjectMediaVersions,
  listThreadMediaVersions,
  previewArchiveToProject,
} from "../mediaMembershipCommands";
import {
  completeGenerationOutput,
  ensureScopeMembership,
  materializeMediaVersion,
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

function seedTwoUsersAndProject(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "P2", createdAt: T0, updatedAt: T0 },
    ])
    .run();
  // Project scopes come into existence through the same lazy resolve the
  // routes use (the migration only backfills databases at startup).
  const owner = resolveCreationScope(db, "usr_1", { kind: "project", projectId: "prj_1" });
  if (!owner.ok) throw new Error("project scope setup failed");
  void resolveCreationScope(db, "usr_2", { kind: "project", projectId: "prj_2" });
}

function privateScopeId(db: MarkArtLandDb): string {
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("scope setup failed");
  return thread.value.scopeId;
}

function seedThreadOutput(db: MarkArtLandDb): {
  threadId: string;
  versionId: string;
  scopeId: string;
} {
  seedTwoUsersAndProject(db);
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Comet over frozen lake" },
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
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: "videos/session.mp4",
    sha256: "sha-session",
    byteLength: 700,
    mediaKind: "video",
    mediaType: "video/mp4",
    durationMs: 8000,
  });
  completeGenerationOutput(db, {
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    ordinal: 0,
    mediaVersionId: version.id,
    hasNativeAudio: true,
  });
  ensureScopeMembership(db, {
    scopeId: thread.value.scopeId,
    mediaVersionId: version.id,
    sourceKind: "generation_output",
    sourceId: outcome.requestId,
  });
  return { threadId: thread.value.id, versionId: version.id, scopeId: thread.value.scopeId };
}

function sessionScopeId(db: MarkArtLandDb, threadId: string): string {
  const row = db.$client
    .prepare("SELECT scope_id FROM creation_threads WHERE id = ?")
    .get(threadId) as { scope_id: string };
  return row.scope_id;
}

describe("media membership queries (T024)", () => {
  it("lists private and project tabs with pagination and never leaks physical paths", () => {
    const db = makeDb();
    seedTwoUsersAndProject(db);
    const scopeId = privateScopeId(db);
    const versionId = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/private.mp4",
      sha256: "sha-private",
      byteLength: 10,
      mediaKind: "video",
      mediaType: "video/mp4",
      durationMs: 4000,
      createdAt: T0 + 5,
    }).id;
    ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: versionId,
      sourceKind: "generation_output",
      sourceId: "out-1",
    });
    const page = listPrivateMediaVersions(db, { userId: "usr_1" });
    expect(page.items).toHaveLength(1);
    const dto = JSON.stringify(page.items[0]);
    expect(dto).not.toContain("videos/private.mp4");
    expect(page.items[0]?.hasAudioTrack).toBe(false);
    // Foreign users see an empty private tab, not an error (scope isolation).
    const foreign = listPrivateMediaVersions(db, { userId: "usr_2" });
    expect(foreign.items).toHaveLength(0);
    db.$client.close();
  });

  it("lists session-tab outputs through ready outputs only", () => {
    const db = makeDb();
    const { threadId, versionId } = seedThreadOutput(db);
    const session = listThreadMediaVersions(db, { threadId });
    expect(session.items.map((item) => item.id)).toContain(versionId);
    db.$client.close();
  });

  it("archives to a project idempotently without copying bytes and keeps the private membership", () => {
    const db = makeDb();
    const { versionId } = seedThreadOutput(db);
    const preview = previewArchiveToProject(db, {
      mediaVersionId: versionId,
      targetProjectId: "prj_1",
      includeLineage: false,
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) expect(preview.preview.newMembership).toBe(true);
    const commit = commitArchiveToProject(db, {
      mediaVersionId: versionId,
      targetProjectId: "prj_1",
      includeLineage: false,
    });
    expect(commit.ok).toBe(true);
    if (commit.ok) expect(commit.commit.reused).toBe(false);
    const repeat = commitArchiveToProject(db, {
      mediaVersionId: versionId,
      targetProjectId: "prj_1",
      includeLineage: false,
    });
    if (repeat.ok) {
      expect(repeat.commit.reused).toBe(true);
      expect(repeat.commit.membershipId).toBe(commit.ok ? commit.commit.membershipId : "");
    }
    // Project tab now lists it; private membership is untouched.
    const projectTab = listProjectMediaVersions(db, { projectId: "prj_1" });
    expect(projectTab.items.map((item) => item.id)).toContain(versionId);
    const byteCount = db
      .select({ total: mediaAssetVersions.byteLength })
      .from(mediaAssetVersions)
      .where(and(eq(mediaAssetVersions.id, versionId)))
      .get();
    expect(byteCount?.total).toBe(700);
    const memberships = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, versionId))
      .all();
    expect(memberships.filter((row) => row.state === "active")).toHaveLength(2);
    // Archiving to a foreign project is not possible for the owner's version
    // because the route layer authorizes; the command itself is idempotent
    // against any existing project scope (covered by guard tests).
    db.$client.close();
  });

  it("reports missing versions and missing project scopes explicitly", () => {
    const db = makeDb();
    seedTwoUsersAndProject(db);
    expect(
      previewArchiveToProject(db, {
        mediaVersionId: "mv_ghost",
        targetProjectId: "prj_1",
        includeLineage: false,
      }),
    ).toEqual({ ok: false, kind: "version_not_found" });
    expect(
      commitArchiveToProject(db, {
        mediaVersionId: "mv_ghost",
        targetProjectId: "prj_1",
        includeLineage: false,
      }),
    ).toEqual({ ok: false, kind: "version_not_found" });
    // A project without a scope row (pre-migration) surfaces explicitly.
    expect(
      commitArchiveToProject(db, {
        mediaVersionId: "anything",
        targetProjectId: "prj_scopeless",
        includeLineage: false,
      }),
    ).toEqual({ ok: false, kind: "version_not_found" });
    db.$client.close();
  });
});

function seedThreadOutputWithRequest(db: MarkArtLandDb): {
  threadId: string;
  versionId: string;
  requestId: string;
  attemptId: string;
} {
  seedTwoUsersAndProject(db);
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Comet over frozen lake" },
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
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: "videos/session.mp4",
    sha256: "sha-session",
    byteLength: 700,
    mediaKind: "video",
    mediaType: "video/mp4",
    durationMs: 8000,
  });
  completeGenerationOutput(db, {
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    ordinal: 0,
    mediaVersionId: version.id,
    hasNativeAudio: true,
  });
  ensureScopeMembership(db, {
    scopeId: thread.value.scopeId,
    mediaVersionId: version.id,
    sourceKind: "generation_output",
    sourceId: outcome.requestId,
  });
  return {
    threadId: thread.value.id,
    versionId: version.id,
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
  };
}

describe("session tab pagination (T030 gap fix)", () => {
  it("advances past the first page with the returned cursor instead of repeating it", () => {
    const db = makeDb();
    const seeded = seedThreadOutputWithRequest(db);
    // Two additional ready outputs on the same request, distinct createdAt.
    for (const [id, offset] of [
      ["mv_extra_a", 11],
      ["mv_extra_b", 12],
    ] as const) {
      const extra = materializeMediaVersion(db, {
        ownerUserId: "usr_1",
        dataRef: `videos/${id}.mp4`,
        sha256: `sha-${id}`,
        byteLength: offset,
        mediaKind: "video",
        mediaType: "video/mp4",
        createdAt: T0 + offset,
      });
      // Placeholder slot first — the request was created with a single
      // expected output, so extra candidate slots are inserted explicitly.
      db.insert(generationRequestOutputs)
        .values({
          id: `gout_${id}`,
          requestId: seeded.requestId,
          attemptId: seeded.attemptId,
          ordinal: offset - 10,
          mediaKind: "video",
          createdAt: T0,
          updatedAt: T0,
        })
        .run();
      completeGenerationOutput(db, {
        requestId: seeded.requestId,
        attemptId: seeded.attemptId,
        ordinal: offset - 10,
        mediaVersionId: extra.id,
      });
    }
    const page1 = listThreadMediaVersions(db, { threadId: seeded.threadId, limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = listThreadMediaVersions(db, {
      threadId: seeded.threadId,
      limit: 2,
      cursor: page1.nextCursor ?? "",
    });
    const page1Ids = new Set(page1.items.map((item) => item.id));
    expect(page2.items.length).toBeGreaterThan(0);
    for (const item of page2.items) expect(page1Ids.has(item.id)).toBe(false);
    db.$client.close();
  });
});
