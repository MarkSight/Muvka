import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * T-E05-F05-030 route-level contract tests (C-007/C-008, D-008/D-014/D-023).
 *
 * Real SQLite (:memory:) database, real commands and the real route handlers;
 * only the cookie-session guard is stubbed, because next/headers cookies() has
 * no request scope under vitest (same harness choice as
 * creation/threads/route.test.ts). Covers both T030 surfaces: the assets
 * collection tabs and the media-version copy-to-project two-step archive.
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  createDb,
  runMigrations,
  creationScopes,
  creationThreads,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationAttempts,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  users,
} = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { POST: POST_COPY } = await import("@/app/api/media-versions/[id]/copy-to-project/route");
const { createCreationThread, resolveCreationScope } = await import(
  "@/lib/server/dataObjects/creationThreadCommands"
);
const { materializeMediaVersion, ensureScopeMembership } = await import(
  "@/lib/server/dataObjects/mediaVersionCommands"
);
const { createGenerationRequest } = await import(
  "@/lib/server/dataObjects/generationRequestCommands"
);
const { MINIMAX_GENERATION_PROFILES } = await import("@markartland/providers");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();

const ASSETS_URL = "http://localhost/api/creation/assets";
const T0 = 1_700_000_000_000;
let versionSeq = 0;

function seedProjects(): void {
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: T0, updatedAt: T0 },
    ])
    .run();
}

function seedMediaVersion(
  ownerUserId: string,
  mediaKind: "image" | "video" = "video",
  createdAt = T0,
): string {
  versionSeq += 1;
  const version = materializeMediaVersion(db, {
    ownerUserId,
    // Data refs stay server-side; the DTO must never leak them.
    dataRef: `creation/${ownerUserId}/secret-${versionSeq}.mp4`,
    sha256: `hash-${versionSeq}`,
    byteLength: 1000 + versionSeq,
    mediaKind,
    mediaType: mediaKind === "video" ? "video/mp4" : "image/png",
    width: 1920,
    height: 1080,
    durationMs: mediaKind === "video" ? 8000 : null,
    createdAt,
  });
  return version.id;
}

function privateScopeId(userId = "usr_1"): string {
  const scope = resolveCreationScope(db, userId, { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  return scope.value.id;
}

function projectScopeId(projectId: string): string {
  const scope = resolveCreationScope(db, "usr_1", { kind: "project", projectId });
  if (!scope.ok) throw new Error("project scope setup failed");
  return scope.value.id;
}

function projectMembershipIds(projectId: string): string[] {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  if (!scope) return [];
  return db
    .select({ id: mediaAssetMemberships.id })
    .from(mediaAssetMemberships)
    .where(eq(mediaAssetMemberships.scopeId, scope.id))
    .all()
    .map((row) => row.id);
}

function createPrivateThread(userId = "usr_1"): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function videoRecipe() {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "黄昏时分的城市天际线延时摄影" },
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
  };
}

function getAssets(query = "") {
  return GET(new Request(`${ASSETS_URL}${query}`));
}

function copyToProject(mediaVersionId: string, body: unknown) {
  return POST_COPY(
    new Request(`http://localhost/api/media-versions/${mediaVersionId}/copy-to-project`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: mediaVersionId }) },
  );
}

interface MediaVersionItem {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
}

const DTO_KEYS = [
  "id",
  "mediaKind",
  "mediaType",
  "byteLength",
  "width",
  "height",
  "durationMs",
  "fps",
  "hasAudioTrack",
  "createdAt",
  "sourceKind",
  "displayName",
].sort();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // FK-safe wipe (foreign_keys=ON; restrict edges point at scopes/versions).
  db.delete(generationRequestInputs).run();
  db.delete(generationRequestOutputs).run();
  db.delete(generationAttempts).run();
  db.delete(generationEvents).run();
  db.delete(generationRequests).run();
  db.delete(mediaAssetMemberships).run();
  db.delete(mediaAssetVersions).run();
  db.delete(creationThreads).run();
  db.delete(creationScopes).run();
  db.delete(projects).run();
  seedProjects();
});

describe("GET /api/creation/assets", () => {
  it("pages the private tab with a stable keyset cursor", async () => {
    const scopeId = privateScopeId();
    const ids = [
      seedMediaVersion("usr_1", "video", T0),
      seedMediaVersion("usr_1", "video", T0 + 1),
      seedMediaVersion("usr_1", "video", T0 + 2),
    ];
    for (const id of ids) {
      ensureScopeMembership(db, {
        scopeId,
        mediaVersionId: id,
        sourceKind: "upload",
        sourceId: id,
      });
    }

    const page1 = await getAssets("?tab=private&limit=2");
    expect(page1.status).toBe(200);
    const page1Body = (await page1.json()) as {
      items: MediaVersionItem[];
      nextCursor: string | null;
    };
    expect(page1Body.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await getAssets(
      `?tab=private&limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
    );
    expect(page2.status).toBe(200);
    const page2Body = (await page2.json()) as {
      items: MediaVersionItem[];
      nextCursor: string | null;
    };
    expect(page2Body.items.map((item) => item.id)).toEqual([ids[0]]);
    expect(page2Body.nextCursor).toBeNull();
  });

  it("exposes only opaque metadata — no physical path, hash or data ref", async () => {
    const scopeId = privateScopeId();
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });

    const body = (await (await getAssets("?tab=private")).json()) as {
      items: MediaVersionItem[];
    };
    expect(body.items).toHaveLength(1);
    expect(Object.keys(body.items[0]!).sort()).toEqual(DTO_KEYS);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("secret-"); // dataRef fragment
    expect(serialized).not.toContain("hash-"); // sha256
    expect(serialized).not.toContain("sha256");
  });

  it("filters the private tab by mediaKind", async () => {
    const scopeId = privateScopeId();
    const videoId = seedMediaVersion("usr_1", "video", T0);
    const imageId = seedMediaVersion("usr_1", "image", T0 + 1);
    for (const id of [videoId, imageId]) {
      ensureScopeMembership(db, {
        scopeId,
        mediaVersionId: id,
        sourceKind: "upload",
        sourceId: id,
      });
    }

    const body = (await (await getAssets("?tab=private&mediaKind=image")).json()) as {
      items: MediaVersionItem[];
    };
    expect(body.items.map((item) => item.id)).toEqual([imageId]);
  });

  it("lists the project tab after the ownership check", async () => {
    const scopeId = projectScopeId("prj_1");
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: versionId,
      sourceKind: "archive",
      sourceId: versionId,
    });

    const response = await getAssets("?tab=project&projectId=prj_1");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: MediaVersionItem[] };
    expect(body.items.map((item) => item.id)).toEqual([versionId]);
  });

  it("reads foreign, missing and deleted projects as not found", async () => {
    expect((await getAssets("?tab=project&projectId=prj_2")).status).toBe(404);
    expect((await getAssets("?tab=project&projectId=prj_missing")).status).toBe(404);
    db.update(projects).set({ deletedAt: 1 }).where(eq(projects.id, "prj_1")).run();
    expect((await getAssets("?tab=project&projectId=prj_1")).status).toBe(404);
  });

  it("lists the session tab for the owner's ready outputs", async () => {
    const threadId = createPrivateThread();
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId,
      clientRequestId: "crq_session_1",
      recipe: videoRecipe(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: [{ providerId: "hailuo-minimax", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("request setup failed");
    const versionId = seedMediaVersion("usr_1", "video", T0);
    const placeholder = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, outcome.requestId))
      .get();
    db.update(generationRequestOutputs)
      .set({ mediaVersionId: versionId, state: "ready", updatedAt: T0 })
      .where(eq(generationRequestOutputs.id, placeholder!.id))
      .run();

    const response = await getAssets(`?tab=session&threadId=${threadId}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: MediaVersionItem[] };
    expect(body.items.map((item) => item.id)).toEqual([versionId]);
  });

  it("reads foreign and missing session threads as not found", async () => {
    const threadId = createPrivateThread(); // usr_1's thread
    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await getAssets(`?tab=session&threadId=${threadId}`)).status).toBe(404);
    expect((await getAssets("?tab=session&threadId=thr_missing")).status).toBe(404);
  });

  it("rejects malformed queries with invalid_input", async () => {
    expect((await getAssets("")).status).toBe(400);
    expect((await getAssets("?tab=bogus")).status).toBe(400);
    expect((await getAssets("?tab=session")).status).toBe(400);
    expect((await getAssets("?tab=project")).status).toBe(400);
    expect((await getAssets("?tab=private&limit=0")).status).toBe(400);
    expect((await getAssets("?tab=private&limit=abc")).status).toBe(400);
    expect((await getAssets("?tab=private&mediaKind=pdf")).status).toBe(400);
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await getAssets("?tab=private")).status).toBe(401);
  });
});

describe("POST /api/media-versions/[id]/copy-to-project", () => {
  it("previews without writing, then commits idempotently on the membership pair", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    const targetScopeId = projectScopeId("prj_1");

    // Preview (no confirm): a read-only plan — zero membership rows.
    const preview = await copyToProject(versionId, { targetProjectId: "prj_1" });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      preview: {
        mediaVersionId: string;
        targetProjectId: string;
        targetScopeId: string;
        newMembership: boolean;
        noByteCopy: boolean;
        lineageVersionIds: string[];
      };
    };
    expect(previewBody.preview).toEqual({
      mediaVersionId: versionId,
      targetProjectId: "prj_1",
      targetScopeId,
      newMembership: true,
      noByteCopy: true,
      lineageVersionIds: [],
    });
    expect(projectMembershipIds("prj_1")).toHaveLength(0);

    const commit = await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      commit: {
        mediaVersionId: string;
        targetScopeId: string;
        membershipId: string;
        reused: boolean;
        lineageCommitted: number;
      };
    };
    expect(commitBody.commit).toMatchObject({
      mediaVersionId: versionId,
      targetScopeId,
      reused: false,
      lineageCommitted: 0,
    });
    expect(projectMembershipIds("prj_1")).toHaveLength(1);

    // Replay commit: the (scope, version) unique pair answers reused=true.
    const replay = await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      commit: { membershipId: string; reused: boolean };
    };
    expect(replayBody.commit.reused).toBe(true);
    expect(replayBody.commit.membershipId).toBe(commitBody.commit.membershipId);
    expect(projectMembershipIds("prj_1")).toHaveLength(1);
  });

  it("previews lineage siblings only when includeLineage is requested", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    const siblingId = seedMediaVersion("usr_1", "video", T0 + 1);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    // The project scope row must exist before any archive step can pass the
    // guard (beforeEach wiped scopes; the guard reads the scope, not the row).
    projectScopeId("prj_1");
    // Wire both versions as inputs of one frozen request → lineage siblings.
    const threadId = createPrivateThread();
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId,
      clientRequestId: "crq_lineage_1",
      recipe: videoRecipe(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: [{ providerId: "hailuo-minimax", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("request setup failed");
    db.insert(generationRequestInputs)
      .values([
        {
          id: "gri_lineage_a",
          requestId: outcome.requestId,
          mediaVersionId: versionId,
          role: "reference",
          ordinal: 0,
          frozenHash: "hash-a",
          sourceScopeId: privateScopeId(),
          createdAt: T0,
        },
        {
          id: "gri_lineage_b",
          requestId: outcome.requestId,
          mediaVersionId: siblingId,
          role: "reference",
          ordinal: 1,
          frozenHash: "hash-b",
          sourceScopeId: privateScopeId(),
          createdAt: T0,
        },
      ])
      .run();

    const plain = (await (await copyToProject(versionId, { targetProjectId: "prj_1" })).json()) as {
      preview: { lineageVersionIds: string[] };
    };
    expect(plain.preview.lineageVersionIds).toEqual([]);

    const withLineage = await copyToProject(versionId, {
      targetProjectId: "prj_1",
      includeLineage: true,
    });
    expect(withLineage.status).toBe(200);
    const lineageBody = (await withLineage.json()) as {
      preview: { lineageVersionIds: string[] };
    };
    expect(lineageBody.preview.lineageVersionIds).toEqual([siblingId]);
  });

  it("reads unknown, invisible and unauthorized targets as not found without writing", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    // A foreign version that is visible only inside usr_2's private scope.
    const foreignVersion = seedMediaVersion("usr_2", "video", T0 + 1);
    ensureScopeMembership(db, {
      scopeId: privateScopeId("usr_2"),
      mediaVersionId: foreignVersion,
      sourceKind: "upload",
      sourceId: foreignVersion,
    });

    expect((await copyToProject("mdv_missing", { targetProjectId: "prj_1" })).status).toBe(404);
    expect((await copyToProject(foreignVersion, { targetProjectId: "prj_1" })).status).toBe(404);
    expect((await copyToProject(versionId, { targetProjectId: "prj_2" })).status).toBe(404);
    db.update(projects).set({ deletedAt: 1 }).where(eq(projects.id, "prj_1")).run();
    expect(
      (await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true })).status,
    ).toBe(404);

    expect(projectMembershipIds("prj_1")).toHaveLength(0);
  });

  it("rejects forged ownership fields with invalid_input (strict body)", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    for (const forged of [
      { targetProjectId: "prj_1", userId: "usr_2" },
      { targetProjectId: "prj_1", scopeId: "scs_forge" },
      { targetProjectId: "prj_1", projectId: "prj_2" },
    ]) {
      const response = await copyToProject(versionId, forged);
      expect(response.status).toBe(400);
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await copyToProject("mdv_x", { targetProjectId: "prj_1" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});
