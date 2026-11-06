import { fileURLToPath } from "node:url";
import {
  type MuvkaDb,
  createDb,
  creationScopes,
  creationThreads,
  generationAttempts,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  providerFileReferences,
  referenceBreakdowns,
  runMigrations,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETENTION_MS,
  collectGarbageMediaVersions,
  previewGarbageMediaVersions,
} from "../mediaVersionGc";

const drizzleDir = fileURLToPath(
  new URL("../../../../../../../packages/db/drizzle", import.meta.url),
);

/** 固定基准时间（2023-11-14T22:13:20Z），`now` 一律传它，回收判定不随系统时钟变。 */
const T0 = 1_700_000_000_000;
/** 一天的毫秒数，用来把 7 天保留窗口写成可读的边界。 */
const DAY = 24 * 60 * 60 * 1000;

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, drizzleDir);
  return db;
}

function insertUser(id = "u1"): void {
  db.insert(users)
    .values({ id, name: `user-${id}`, passwordHash: "hash", locale: "en", createdAt: T0 })
    .run();
}

function insertVersion(input: {
  id: string;
  ownerUserId?: string;
  dataRef?: string;
  sha256?: string;
  byteLength?: number;
  createdAt?: number;
}): void {
  db.insert(mediaAssetVersions)
    .values({
      id: input.id,
      ownerUserId: input.ownerUserId ?? "u1",
      dataRef: input.dataRef ?? `obj://images/${input.id}`,
      sha256: input.sha256 ?? `sha-${input.id}`,
      byteLength: input.byteLength ?? 1024,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: input.createdAt ?? T0,
    })
    .run();
}

function insertProjectScope(scopeId: string, projectId: string, ownerUserId = "u1"): void {
  db.insert(projects)
    .values({
      id: projectId,
      userId: ownerUserId,
      name: `project-${projectId}`,
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
  db.insert(creationScopes)
    .values({ id: scopeId, kind: "project", ownerUserId, projectId, createdAt: T0 })
    .run();
}

function insertMembership(input: {
  id: string;
  scopeId: string;
  mediaVersionId: string;
  state?: "active" | "removed";
  removedAt?: number;
  createdAt?: number;
}): void {
  const state = input.state ?? "active";
  db.insert(mediaAssetMemberships)
    .values({
      id: input.id,
      scopeId: input.scopeId,
      mediaVersionId: input.mediaVersionId,
      sourceKind: "session",
      sourceId: "thread-1",
      state,
      createdAt: input.createdAt ?? T0,
      removedAt: state === "removed" ? (input.removedAt ?? T0) : null,
    })
    .run();
}

function insertThread(id: string, scopeId: string): void {
  db.insert(creationThreads).values({ id, scopeId, createdAt: T0, updatedAt: T0 }).run();
}

function insertRequest(id: string, scopeId: string, threadId: string): void {
  db.insert(generationRequests)
    .values({
      id,
      scopeId,
      threadId,
      clientRequestId: `client-${id}`,
      modality: "image",
      recipe: {},
      recipeHash: `recipe-${id}`,
      capabilitySnapshot: {},
      resolverTrace: {},
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
}

function insertAttempt(id: string, requestId: string): void {
  db.insert(generationAttempts)
    .values({
      id,
      requestId,
      ordinal: 0,
      providerId: "provider-a",
      profileId: "profile-a",
      profileVersion: 1,
      wireSummary: {},
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
}

function insertOutput(input: {
  id: string;
  requestId: string;
  attemptId: string;
  ordinal?: number;
  state: string;
  mediaVersionId: string | null;
}): void {
  db.insert(generationRequestOutputs)
    .values({
      id: input.id,
      requestId: input.requestId,
      attemptId: input.attemptId,
      ordinal: input.ordinal ?? 0,
      state: input.state,
      mediaVersionId: input.mediaVersionId,
      mediaKind: "image",
      errorReason:
        input.state === "failed" || input.state === "quarantined" ? "provider error" : null,
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
}

function insertInput(input: {
  id: string;
  requestId: string;
  mediaVersionId: string;
  sourceScopeId: string;
}): void {
  db.insert(generationRequestInputs)
    .values({
      id: input.id,
      requestId: input.requestId,
      mediaVersionId: input.mediaVersionId,
      role: "reference_image",
      ordinal: 0,
      frozenHash: `frozen-${input.id}`,
      sourceScopeId: input.sourceScopeId,
      createdAt: T0,
    })
    .run();
}

function insertProviderFileReference(input: { id: string; sha256: string }): void {
  db.insert(providerFileReferences)
    .values({
      id: input.id,
      localRef: `storage/images/${input.id}.png`,
      sha256: input.sha256,
      byteLength: 1024,
      mediaType: "image/png",
      providerId: "provider-a",
      modelName: "model-a",
      createdAt: T0,
      updatedAt: T0,
    })
    .run();
}

function versionRow(id: string) {
  return db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, id)).get();
}

function membershipRows(versionId: string) {
  return db
    .select()
    .from(mediaAssetMemberships)
    .where(eq(mediaAssetMemberships.mediaVersionId, versionId))
    .all();
}

let db: MuvkaDb;

beforeEach(() => {
  db = makeDb();
});

describe("mediaVersionGc", () => {
  it("defaults the retention window to 7 days", () => {
    expect(DEFAULT_RETENTION_MS).toBe(7 * DAY);
  });

  it("keeps a version shared by another scope's active membership", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertProjectScope("scope-b", "p-b");
    insertProjectScope("scope-c", "p-c");
    insertVersion({ id: "v1" });
    insertMembership({ id: "m-a", scopeId: "scope-a", mediaVersionId: "v1", state: "active" });
    insertMembership({ id: "m-b", scopeId: "scope-b", mediaVersionId: "v1", state: "active" });
    insertMembership({
      id: "m-c",
      scopeId: "scope-c",
      mediaVersionId: "v1",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });

    const discard = vi.fn();
    const report = await collectGarbageMediaVersions(db, { now: T0, discard });

    expect(report.scanned).toBe(1);
    expect(report.eligible).toEqual([]);
    expect(report.discarded).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
    expect(versionRow("v1")).toBeDefined();
    expect(membershipRows("v1")).toHaveLength(3);
  });

  it("collects a version only after its removed membership passes retention", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    const removedAt = T0 - 6 * DAY;
    insertVersion({ id: "v2" });
    insertMembership({
      id: "m-1",
      scopeId: "scope-a",
      mediaVersionId: "v2",
      state: "removed",
      removedAt,
    });

    const discard = vi.fn(async (_db: MuvkaDb, _dataRef: string, _versionId: string) => {});
    const early = await collectGarbageMediaVersions(db, { now: T0, discard });
    expect(early.eligible).toEqual([]);
    expect(early.discarded).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
    expect(versionRow("v2")).toBeDefined();
    expect(membershipRows("v2")).toHaveLength(1);

    const late = await collectGarbageMediaVersions(db, {
      now: removedAt + DEFAULT_RETENTION_MS + 1,
      discard,
    });
    expect(late.eligible).toHaveLength(1);
    expect(late.eligible[0]).toEqual({
      id: "v2",
      dataRef: "obj://images/v2",
      sha256: "sha-v2",
      byteLength: 1024,
      removedAt,
    });
    expect(late.discarded).toEqual([{ id: "v2", dataRef: "obj://images/v2" }]);
    expect(late.failed).toEqual([]);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith(db, "obj://images/v2", "v2");
    expect(versionRow("v2")).toBeUndefined();
    expect(membershipRows("v2")).toHaveLength(0);
  });

  it("never collects versions referenced by generation lineage but ignores deleted outputs", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertThread("t1", "scope-a");
    insertRequest("r1", "scope-a", "t1");
    insertAttempt("a1", "r1");
    const longRemoved = T0 - 30 * DAY;

    insertVersion({ id: "v-input" });
    insertMembership({
      id: "m-i",
      scopeId: "scope-a",
      mediaVersionId: "v-input",
      state: "removed",
      removedAt: longRemoved,
    });
    insertInput({
      id: "in-1",
      requestId: "r1",
      mediaVersionId: "v-input",
      sourceScopeId: "scope-a",
    });

    insertVersion({ id: "v-ready" });
    insertMembership({
      id: "m-r",
      scopeId: "scope-a",
      mediaVersionId: "v-ready",
      state: "removed",
      removedAt: longRemoved,
    });
    insertOutput({
      id: "o-ready",
      requestId: "r1",
      attemptId: "a1",
      ordinal: 0,
      state: "ready",
      mediaVersionId: "v-ready",
    });

    insertVersion({ id: "v-deleted" });
    insertMembership({
      id: "m-d",
      scopeId: "scope-a",
      mediaVersionId: "v-deleted",
      state: "removed",
      removedAt: longRemoved,
    });
    insertOutput({
      id: "o-deleted",
      requestId: "r1",
      attemptId: "a1",
      ordinal: 1,
      state: "deleted",
      mediaVersionId: "v-deleted",
    });

    const discard = vi.fn(async () => {});
    const report = await collectGarbageMediaVersions(db, { now: T0, discard });

    expect(report.scanned).toBe(3);
    expect(report.eligible.map((candidate) => candidate.id)).toEqual(["v-deleted"]);
    expect(report.discarded).toEqual([{ id: "v-deleted", dataRef: "obj://images/v-deleted" }]);
    expect(versionRow("v-input")).toBeDefined();
    expect(membershipRows("v-input")).toHaveLength(1);
    expect(versionRow("v-ready")).toBeDefined();
    expect(membershipRows("v-ready")).toHaveLength(1);
    expect(versionRow("v-deleted")).toBeUndefined();
    expect(membershipRows("v-deleted")).toHaveLength(0);
    // 已删除的输出槽作为审计行保留，但悬空的版本指针被清空。
    const deletedOutput = db
      .select()
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.id, "o-deleted"))
      .get();
    expect(deletedOutput?.state).toBe("deleted");
    expect(deletedOutput?.mediaVersionId).toBeNull();
  });

  it("keeps versions whose hash hits the provider upload cache", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertVersion({ id: "v-cached" });
    insertMembership({
      id: "m-1",
      scopeId: "scope-a",
      mediaVersionId: "v-cached",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });
    insertProviderFileReference({ id: "pfr-1", sha256: "sha-v-cached" });

    const report = await collectGarbageMediaVersions(db, {
      now: T0,
      discard: vi.fn(async () => {}),
    });

    expect(report.scanned).toBe(1);
    expect(report.eligible).toEqual([]);
    expect(report.discarded).toEqual([]);
    expect(versionRow("v-cached")).toBeDefined();
    expect(membershipRows("v-cached")).toHaveLength(1);
  });

  it("keeps the DB rows when discard fails and retries on the next run", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertVersion({ id: "v-flaky" });
    insertMembership({
      id: "m-1",
      scopeId: "scope-a",
      mediaVersionId: "v-flaky",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });

    let calls = 0;
    const discard = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("disk busy");
    });

    const first = await collectGarbageMediaVersions(db, { now: T0, discard });
    expect(first.eligible).toHaveLength(1);
    expect(first.discarded).toEqual([]);
    expect(first.failed).toEqual([
      { id: "v-flaky", dataRef: "obj://images/v-flaky", error: "disk busy" },
    ]);
    expect(versionRow("v-flaky")).toBeDefined();
    expect(membershipRows("v-flaky")).toHaveLength(1);

    const second = await collectGarbageMediaVersions(db, { now: T0, discard });
    expect(second.failed).toEqual([]);
    expect(second.discarded).toEqual([{ id: "v-flaky", dataRef: "obj://images/v-flaky" }]);
    expect(versionRow("v-flaky")).toBeUndefined();
    expect(membershipRows("v-flaky")).toHaveLength(0);
    expect(discard).toHaveBeenCalledTimes(2);
  });

  // 从未挂过归属的上传：`createdAt` 超出保留窗口才回收；8 天与 1 天分别卡在窗口两侧。
  it("collects never-referenced uploads once createdAt passes retention", async () => {
    insertUser();
    insertVersion({ id: "v-orphan", createdAt: T0 - 8 * DAY });
    insertVersion({ id: "v-young", createdAt: T0 - DAY });

    const report = await collectGarbageMediaVersions(db, {
      now: T0,
      discard: vi.fn(async () => {}),
    });

    expect(report.scanned).toBe(2);
    expect(report.eligible).toEqual([
      {
        id: "v-orphan",
        dataRef: "obj://images/v-orphan",
        sha256: "sha-v-orphan",
        byteLength: 1024,
        removedAt: null,
      },
    ]);
    expect(report.discarded).toEqual([{ id: "v-orphan", dataRef: "obj://images/v-orphan" }]);
    expect(versionRow("v-orphan")).toBeUndefined();
    expect(versionRow("v-young")).toBeDefined();
  });

  it("previews eligible versions without deleting anything", () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    const removedAt = T0 - 30 * DAY;
    insertVersion({ id: "v-preview" });
    insertMembership({
      id: "m-1",
      scopeId: "scope-a",
      mediaVersionId: "v-preview",
      state: "removed",
      removedAt,
    });

    const preview = previewGarbageMediaVersions(db, { now: T0 });

    expect(preview.scanned).toBe(1);
    expect(preview.eligible).toEqual([
      {
        id: "v-preview",
        dataRef: "obj://images/v-preview",
        sha256: "sha-v-preview",
        byteLength: 1024,
        removedAt,
      },
    ]);
    expect(versionRow("v-preview")).toBeDefined();
    expect(membershipRows("v-preview")).toHaveLength(1);
  });

  it("respects maxBatch and leaves the remainder for the next run", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertVersion({ id: "v-old-1" });
    insertVersion({ id: "v-old-2" });
    insertMembership({
      id: "m-1",
      scopeId: "scope-a",
      mediaVersionId: "v-old-1",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });
    insertMembership({
      id: "m-2",
      scopeId: "scope-a",
      mediaVersionId: "v-old-2",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });

    const first = await collectGarbageMediaVersions(db, {
      now: T0,
      maxBatch: 1,
      discard: vi.fn(async () => {}),
    });
    expect(first.eligible.map((candidate) => candidate.id)).toEqual(["v-old-1"]);
    expect(first.discarded).toEqual([{ id: "v-old-1", dataRef: "obj://images/v-old-1" }]);
    expect(versionRow("v-old-2")).toBeDefined();

    const second = await collectGarbageMediaVersions(db, {
      now: T0,
      maxBatch: 1,
      discard: vi.fn(async () => {}),
    });
    expect(second.eligible.map((candidate) => candidate.id)).toEqual(["v-old-2"]);
    expect(second.discarded).toEqual([{ id: "v-old-2", dataRef: "obj://images/v-old-2" }]);
    expect(versionRow("v-old-1")).toBeUndefined();
    expect(versionRow("v-old-2")).toBeUndefined();
  });

  it("被拉片引用的参考片不回收；删拉片后过保留期可回收", async () => {
    insertUser();
    insertProjectScope("scope-a", "p-a");
    insertVersion({ id: "v-ref", createdAt: T0 - 30 * DAY });
    insertMembership({
      id: "m-ref",
      scopeId: "scope-a",
      mediaVersionId: "v-ref",
      state: "removed",
      removedAt: T0 - 30 * DAY,
    });
    db.insert(referenceBreakdowns)
      .values({
        id: "rbd_1",
        projectId: "p-a",
        sourceMediaVersionId: "v-ref",
        params: {},
        createdAt: T0,
        updatedAt: T0,
      })
      .run();

    const discard = vi.fn(async () => {});
    const held = await collectGarbageMediaVersions(db, { now: T0, discard });
    expect(held.eligible).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
    expect(versionRow("v-ref")).toBeDefined();

    db.delete(referenceBreakdowns).where(eq(referenceBreakdowns.id, "rbd_1")).run();
    const released = await collectGarbageMediaVersions(db, { now: T0, discard });
    expect(released.discarded).toEqual([{ id: "v-ref", dataRef: "obj://images/v-ref" }]);
    expect(versionRow("v-ref")).toBeUndefined();
  });
});
