/**
 * 分集修订的集成测试：保存点/回滚点、恢复时的关系替换原子性、恢复任务与用量记账在真实 SQLite 上的表现。
 *
 * 回归守卫（2026-08-12）：恢复某一步失败时，修订头、恢复前快照与聚合必须整体回滚，只留旧关系与旧投影，
 * 不得出现半套引用（见 docs/fixlog/20260812-全库逻辑鲁棒性与安全审计.md）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  createDb,
  ensureRevisionReviewSchema,
  episodeProductionWorkspaces,
  episodeRevisionHeads,
  mediaCandidates,
  projects,
  reviewAnnotations,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  tasks,
  usageRecords,
  users,
  versionSnapshots,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperationContext } from "./dataObjects/contracts";
import { restoreEpisodeRevision, saveEpisodeRevision } from "./dataObjects/episodeRevisionCommands";
import { replaceTrackReferences, replaceTrackStoryboards } from "./dataObjects/trackCommands";
import { diffEpisodeRevisions } from "./episodeRevisionDiff";
import { pruneEpisodeRevisionSnapshots } from "./episodeRevisionRetention";
import {
  EPISODE_REVISION_SCHEMA_VERSION,
  type EpisodeRevisionSnapshot,
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
  serializeEpisodeRevision,
} from "./episodeRevisionSerializer";
import { purgeProject } from "./projectDeletion";
import { writeEpisodeStoryboardRows } from "./storyboardWrite";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const temporaryRoots: string[] = [];
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
});

function makeDb() {
  const root = mkdtempSync(join(tmpdir(), "episode-revision-"));
  temporaryRoots.push(root);
  process.env.MARKARTLAND_DATA_DIR = root;
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  return db;
}

function context(expectedVersion?: number): OperationContext {
  return {
    projectId: "prj_1",
    actor: "user",
    source: "api",
    operationId: `revision-${expectedVersion}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}

function seedEpisode(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({ id: "usr_1", name: "Revision User", passwordHash: "hash", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Original episode",
      content: "original content",
      structured: { beat: "opening" },
      extractState: "running",
      errorReason: "worker-only",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(episodeProductionWorkspaces)
    .values({
      id: "epw_1",
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      kind: "storyboard_table",
      content: "workspace",
      structured: { authored: true },
      version: 9,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "asset_1",
      projectId: "prj_1",
      type: "character",
      name: "Revision character",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      trackId: "group-a",
      visualPrompt: "original prompt",
      videoDesc: { camera: "wide" },
      relatedAssetIds: ["asset_1"],
      imagePath: "storage/images/missing.png",
      needsImageGeneration: false,
      generationState: "running",
      retries: [{ at: 1, reason: "worker retry" }],
      subtitle: "line",
      audioPath: "storage/audio/missing.wav",
      audioState: "succeeded",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboardAssets)
    .values({
      id: "sba_1",
      projectId: "prj_1",
      storyboardId: "sb_1",
      assetId: "asset_1",
      assetKind: "asset",
      order: 0,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      order: 0,
      storyboardId: "sb_1",
      prompt: "original track prompt",
      referenceAssetIds: ["asset_1"],
      storyboardImagePath: "storage/images/missing.png",
      lastFrameImagePath: "storage/images/missing-last.png",
      durationSec: 5,
      model: "model-a",
      selectedCandidateId: "candidate_1",
      aspectRatio: "16:9",
      resolution: "1080p",
      state: "running",
      failureReason: "worker-only",
      audioAssetIds: ["audio_1"],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values({ id: "vts_1", projectId: "prj_1", videoTrackId: "trk_1", storyboardId: "sb_1" })
    .run();
  db.insert(videoTrackReferences)
    .values({
      id: "vtr_1",
      projectId: "prj_1",
      videoTrackId: "trk_1",
      sourceKind: "asset",
      sourceId: "asset_1",
      role: "first_frame",
      order: 0,
    })
    .run();
  db.insert(tasks)
    .values({
      id: "task_1",
      projectId: "prj_1",
      type: "video_generation",
      state: "running",
      workerOwner: "worker-a",
      workerHeartbeatAt: 10,
      createdAt: 1,
    })
    .run();
  db.insert(usageRecords)
    .values({ id: "usage_1", projectId: "prj_1", source: "task:video", createdAt: 1 })
    .run();
  db.insert(mediaCandidates)
    .values({
      id: "candidate_1",
      projectId: "prj_1",
      targetKind: "video_track",
      targetId: "trk_1",
      mediaKind: "video",
      filePath: "storage/videos/candidate.mp4",
      state: "succeeded",
      selected: true,
      createdAt: 1,
    })
    .run();
}

function snapshot(overrides: Partial<EpisodeRevisionSnapshot> = {}): EpisodeRevisionSnapshot {
  return {
    schemaVersion: EPISODE_REVISION_SCHEMA_VERSION,
    episode: { id: "ep_1", episode: 1, name: "Episode", content: "", structured: {} },
    workspaces: [],
    storyboards: [],
    storyboardAssets: [],
    videoTracks: [],
    videoTrackStoryboards: [],
    videoTrackReferences: [],
    ...overrides,
  };
}

describe("episode revision integration", () => {
  it("creates the revision schema for current databases and repairs an older database shape idempotently", () => {
    const current = makeDb();
    expect(
      current.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('episode_revision_heads', 'review_annotations') ORDER BY name",
        )
        .all(),
    ).toEqual([{ name: "episode_revision_heads" }, { name: "review_annotations" }]);

    current.$client.exec(`
      DROP TABLE review_annotations;
      DROP TABLE episode_revision_heads;
    `);
    ensureRevisionReviewSchema(current);
    ensureRevisionReviewSchema(current);
    const indexes = current.$client
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'episode_revision_heads_%' ORDER BY name",
      )
      .all() as { name: string }[];
    expect(indexes.map((row) => row.name)).toEqual([
      "episode_revision_heads_episode_unique",
      "episode_revision_heads_project_idx",
    ]);
  });

  it("regression: rolls back the first compatibility DDL when the second table cannot be created (2026-08-12)", () => {
    const db = makeDb();
    db.$client.exec(`
      DROP TABLE review_annotations;
      DROP TABLE episode_revision_heads;
      CREATE VIEW review_annotations AS SELECT 1 AS id;
    `);

    expect(() => ensureRevisionReviewSchema(db)).toThrow();

    expect(
      db.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episode_revision_heads'",
        )
        .get(),
    ).toBeUndefined();
  });

  it("serializes the authored aggregate with stable ids, order and roles while excluding media, task, usage and worker state", () => {
    const db = makeDb();
    seedEpisode(db);

    const value = serializeEpisodeRevision(db, "prj_1", "ep_1");

    expect(value).toMatchObject({
      episode: { id: "ep_1", content: "original content" },
      workspaces: [{ id: "epw_1", kind: "storyboard_table" }],
      storyboards: [{ id: "sb_1", order: 0, trackId: "group-a" }],
      storyboardAssets: [{ id: "sba_1", storyboardId: "sb_1", order: 0 }],
      videoTracks: [{ id: "trk_1", order: 0, storyboardId: "sb_1" }],
      videoTrackStoryboards: [{ id: "vts_1", storyboardId: "sb_1", order: 0 }],
      videoTrackReferences: [{ id: "vtr_1", role: "first_frame", order: 0 }],
    });
    const serialized = JSON.stringify(value);
    for (const excluded of [
      "missing.png",
      "missing.wav",
      "candidate.mp4",
      "worker-a",
      "workerHeartbeatAt",
      "extractState",
      "generationState",
      "selectedCandidateId",
    ]) {
      expect(serialized).not.toContain(excluded);
    }
    expect(db.select().from(tasks).all()).toHaveLength(1);
    expect(db.select().from(usageRecords).all()).toHaveLength(1);
  });

  it("parses both the current snapshot payload and an older payload without a schemaVersion", () => {
    expect(parseEpisodeRevisionSnapshot(JSON.stringify(snapshot()))?.schemaVersion).toBe(1);
    const legacy = snapshot() as Record<string, unknown>;
    delete legacy.schemaVersion;
    expect(parseEpisodeRevisionSnapshot(JSON.stringify(legacy))).toMatchObject({
      episode: { id: "ep_1" },
      storyboards: [],
      videoTracks: [],
    });
  });

  it("snapshots the aggregate before a bulk change and rejects stale expectedVersion without advancing or adding a snapshot", () => {
    const db = makeDb();
    seedEpisode(db);

    const saved = saveEpisodeRevision(db, context(0), "ep_1", { reason: "bulk_edit" });
    expect(saved).toMatchObject({ ok: true, version: 1, value: { snapshotVersion: 0 } });
    const beforeChange = db.select().from(versionSnapshots).all();
    expect(beforeChange).toHaveLength(1);
    expect(parseEpisodeRevisionSnapshot(beforeChange[0]!.snapshot)?.episode.content).toBe(
      "original content",
    );

    db.update(scriptEpisodes)
      .set({ content: "concurrent edit" })
      .where(eq(scriptEpisodes.id, "ep_1"))
      .run();
    const stale = saveEpisodeRevision(db, context(0), "ep_1", { reason: "save_point" });

    expect(stale).toMatchObject({
      ok: false,
      code: "version_conflict",
      details: { currentVersion: 1 },
    });
    expect(stale.ok ? null : stale.details).toMatchObject({
      diffHint: { modified: expect.any(Array) },
    });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(1);
  });

  it("snapshots a changed full storyboard replacement, skips an identical replacement, and enforces CAS", () => {
    const db = makeDb();
    seedEpisode(db);
    const original = {
      id: "sb_1",
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      trackId: "group-a",
      visualPrompt: "original prompt",
      videoDesc: { camera: "wide" },
      subtitle: "line",
      assetIds: ["asset_1"],
    };

    expect(
      writeEpisodeStoryboardRows(
        db,
        "prj_1",
        { id: "ep_1", episode: 1 },
        [{ ...original, visualPrompt: "bulk replacement" }],
        { replace: true, expectedVersion: 0 },
      ),
    ).toMatchObject({ ok: true });
    const beforeBulk = db.select().from(versionSnapshots).all();
    expect(beforeBulk).toHaveLength(1);
    expect(parseEpisodeRevisionSnapshot(beforeBulk[0]!.snapshot)?.storyboards[0]).toMatchObject({
      id: "sb_1",
      visualPrompt: "original prompt",
    });
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(1);

    expect(
      writeEpisodeStoryboardRows(
        db,
        "prj_1",
        { id: "ep_1", episode: 1 },
        [{ ...original, visualPrompt: "bulk replacement" }],
        { replace: true, expectedVersion: 1 },
      ),
    ).toMatchObject({ ok: true, storyboardIds: ["sb_1"] });
    expect(db.select().from(versionSnapshots).all()).toEqual(beforeBulk);

    const stale = writeEpisodeStoryboardRows(
      db,
      "prj_1",
      { id: "ep_1", episode: 1 },
      [{ ...original, visualPrompt: "stale replacement" }],
      { replace: true, expectedVersion: 0 },
    );
    expect(stale).toEqual({ error: "Episode changed after it was loaded" });
    expect(db.select().from(versionSnapshots).all()).toEqual(beforeBulk);
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("bulk replacement");
  });

  it("rolls back a full storyboard replacement together with its pre-snapshot on write failure", () => {
    const db = makeDb();
    seedEpisode(db);
    db.$client.exec(`
      CREATE TRIGGER fail_storyboard_bulk_insert
      BEFORE INSERT ON storyboards
      BEGIN
        SELECT RAISE(ABORT, 'test storyboard bulk failure');
      END;
    `);

    expect(() =>
      writeEpisodeStoryboardRows(
        db,
        "prj_1",
        { id: "ep_1", episode: 1 },
        [{ id: "sb_1", sceneNo: 1, order: 0, visualPrompt: "must roll back" }],
        { replace: true, expectedVersion: 0 },
      ),
    ).toThrow("test storyboard bulk failure");
    expect(db.select().from(episodeRevisionHeads).all()).toHaveLength(0);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("original prompt");
    expect(db.select().from(videoTracks).get()?.id).toBe("trk_1");
  });

  it("snapshots real track relation batches, skips no-ops, enforces CAS, and rolls back failures", () => {
    const db = makeDb();
    seedEpisode(db);

    expect(
      replaceTrackReferences(db, context(0), "trk_1", [
        { sourceKind: "asset", sourceId: "asset_1", role: "reference_image" },
      ]),
    ).toMatchObject({ ok: true });
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(1);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
    expect(
      parseEpisodeRevisionSnapshot(db.select().from(versionSnapshots).get()!.snapshot)
        ?.videoTrackReferences[0],
    ).toMatchObject({ role: "first_frame", sourceId: "asset_1" });

    expect(
      replaceTrackReferences(db, context(1), "trk_1", [
        { sourceKind: "asset", sourceId: "asset_1", role: "reference_image" },
      ]),
    ).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);

    expect(replaceTrackStoryboards(db, context(1), "trk_1", [])).toMatchObject({ ok: true });
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(2);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(2);
    expect(replaceTrackStoryboards(db, context(2), "trk_1", [])).toMatchObject({
      ok: true,
      reused: true,
    });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(2);

    expect(
      replaceTrackReferences(db, context(1), "trk_1", [
        { sourceKind: "asset", sourceId: "asset_1", role: "voice" },
      ]),
    ).toMatchObject({ ok: false, code: "version_conflict" });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(2);

    db.$client.exec(`
      CREATE TRIGGER fail_track_reference_batch
      BEFORE INSERT ON video_track_references
      WHEN NEW.role = 'voice'
      BEGIN
        SELECT RAISE(ABORT, 'test track relation failure');
      END;
    `);
    const refsBefore = db.select().from(videoTrackReferences).all();
    expect(() =>
      replaceTrackReferences(db, context(2), "trk_1", [
        { sourceKind: "asset", sourceId: "asset_1", role: "voice" },
      ]),
    ).toThrow("test track relation failure");
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(2);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(2);
    expect(db.select().from(videoTrackReferences).all()).toEqual(refsBefore);
  });

  it("rejects negative and fractional expectedVersion values before creating revision state", () => {
    for (const invalidVersion of [-1, 0.5]) {
      const db = makeDb();
      seedEpisode(db);

      const result = saveEpisodeRevision(db, context(invalidVersion), "ep_1", {
        reason: "save_point",
      });

      expect(result).toMatchObject({ ok: false, code: "invalid_input" });
      expect(db.select().from(episodeRevisionHeads).all()).toHaveLength(0);
      expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
    }
  });

  it("restores an old snapshot as a new monotonic revision and degrades invalid media without rolling back task, usage or candidate records", () => {
    const db = makeDb();
    seedEpisode(db);
    const saved = saveEpisodeRevision(db, context(0), "ep_1", {
      reason: "save_point",
      note: "baseline",
    });
    expect(saved.ok).toBe(true);
    const target = db.select().from(versionSnapshots).get()!;
    db.update(scriptEpisodes)
      .set({ content: "newer content" })
      .where(eq(scriptEpisodes.id, "ep_1"))
      .run();
    db.update(storyboards)
      .set({ visualPrompt: "newer prompt", imagePath: "storage/images/newer.png" })
      .where(eq(storyboards.id, "sb_1"))
      .run();

    const restored = restoreEpisodeRevision(db, context(1), "ep_1", target.id, {
      confirmDestructive: true,
      note: "before restore",
    });

    expect(restored).toMatchObject({
      ok: true,
      version: 2,
      value: { restoredSnapshotId: target.id, restoredFromVersion: 0 },
    });
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(2);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(2);
    expect(db.select().from(scriptEpisodes).get()?.content).toBe("original content");
    expect(db.select().from(storyboards).get()).toMatchObject({
      id: "sb_1",
      visualPrompt: "original prompt",
      imagePath: null,
      audioPath: null,
      needsImageGeneration: true,
      generationState: "idle",
      audioState: "idle",
    });
    expect(db.select().from(videoTracks).get()).toMatchObject({
      id: "trk_1",
      prompt: "original track prompt",
      storyboardImagePath: null,
      lastFrameImagePath: null,
      selectedCandidateId: null,
      state: "idle",
    });
    expect(db.select().from(tasks).get()).toMatchObject({
      state: "running",
      workerOwner: "worker-a",
    });
    expect(db.select().from(usageRecords).all()).toHaveLength(1);
    expect(db.select().from(mediaCandidates).get()).toMatchObject({
      id: "candidate_1",
      filePath: "storage/videos/candidate.mp4",
      state: "succeeded",
    });
  });

  it("regression: rolls back head, pre-restore snapshot and aggregate when a restore helper rejects invalid relations (2026-08-12)", () => {
    const db = makeDb();
    seedEpisode(db);
    expect(saveEpisodeRevision(db, context(0), "ep_1", { reason: "save_point" }).ok).toBe(true);
    const baseline = serializeEpisodeRevision(db, "prj_1", "ep_1")!;
    const invalid = {
      ...baseline,
      episode: { ...baseline.episode, content: "must not commit" },
      // 稳定 id 与关联能过命令的信封校验，但重复的分镜行必须由分镜恢复 owner 在事务内拒绝。
      storyboards: [baseline.storyboards[0]!, { ...baseline.storyboards[0]! }],
    };
    db.insert(versionSnapshots)
      .values({
        id: "invalid_snapshot",
        projectId: "prj_1",
        objectKind: episodeRevisionObjectKind("ep_1"),
        objectId: "ep_1",
        version: 99,
        snapshot: JSON.stringify(invalid),
        note: "invalid relation fixture",
        createdAt: 99,
      })
      .run();
    const snapshotsBefore = db.select().from(versionSnapshots).all();

    const result = restoreEpisodeRevision(db, context(1), "ep_1", "invalid_snapshot", {
      confirmDestructive: true,
    });

    expect(result).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(episodeRevisionHeads).get()?.version).toBe(1);
    expect(db.select().from(versionSnapshots).all()).toEqual(snapshotsBefore);
    expect(db.select().from(scriptEpisodes).get()?.content).toBe("original content");
    expect(db.select().from(storyboards).get()).toMatchObject({
      id: "sb_1",
      visualPrompt: "original prompt",
      imagePath: "storage/images/missing.png",
    });
    expect(db.select().from(videoTracks).get()).toMatchObject({
      id: "trk_1",
      prompt: "original track prompt",
      state: "running",
    });
  });

  it("diffs stable ids into added, removed, modified, reordered and reference-changed groups and marks unknown schema as opaque", () => {
    const before = snapshot({
      workspaces: [{ id: "epw_removed", kind: "shooting_plan", content: "old" }],
      storyboards: [
        { id: "sb_1", order: 0, trackId: "group-a", visualPrompt: "old", customLegacy: true },
      ],
    });
    const after = snapshot({
      schemaVersion: 2,
      storyboards: [
        { id: "sb_1", order: 2, trackId: "group-b", visualPrompt: "new", customLegacy: true },
        { id: "sb_added", order: 0, trackId: null, visualPrompt: "added" },
      ],
      futureEnvelope: { retained: true },
    });

    const diff = diffEpisodeRevisions(before, after);

    expect(diff.added).toContainEqual(
      expect.objectContaining({ collection: "storyboards", id: "sb_added" }),
    );
    expect(diff.removed).toContainEqual(
      expect.objectContaining({ collection: "workspaces", id: "epw_removed" }),
    );
    expect(diff.modified).toContainEqual(
      expect.objectContaining({
        collection: "storyboards",
        id: "sb_1",
        fields: [{ field: "visualPrompt", before: "old", after: "new" }],
      }),
    );
    expect(diff.reordered).toContainEqual(
      expect.objectContaining({ collection: "storyboards", id: "sb_1" }),
    );
    expect(diff.referenceChanged).toContainEqual(
      expect.objectContaining({ collection: "storyboards", id: "sb_1" }),
    );
    expect(diff.opaque).toEqual(["futureEnvelope", "schemaVersion"]);
  });

  it("paginates equal timestamps by stable id, rejects invalid cursors and compares snapshots outside the current page", async () => {
    const db = makeDb();
    seedEpisode(db);
    db.insert(episodeRevisionHeads)
      .values({ id: "head_1", projectId: "prj_1", episodeId: "ep_1", version: 52, updatedAt: 1 })
      .run();
    for (let index = 0; index < 52; index += 1) {
      const id = `revision_${String(index).padStart(2, "0")}`;
      db.insert(versionSnapshots)
        .values({
          id,
          projectId: "prj_1",
          objectKind: episodeRevisionObjectKind("ep_1"),
          objectId: "ep_1",
          version: index,
          snapshot: JSON.stringify(
            snapshot({ episode: { ...snapshot().episode, content: `content-${index}` } }),
          ),
          note: "",
          createdAt: 100,
        })
        .run();
    }
    vi.doMock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
    vi.doMock("@/lib/server/guard", () => ({ requireProject: async () => ({ id: "prj_1" }) }));
    const { GET } = await import(
      "@/app/api/projects/[projectId]/episodes/[episodeId]/revisions/route"
    );
    const params = { params: Promise.resolve({ projectId: "prj_1", episodeId: "ep_1" }) };

    const firstResponse = await GET(new Request("http://local/revisions"), params);
    const first = (await firstResponse.json()) as {
      revisions: { id: string }[];
      nextCursor: string | null;
    };
    expect(first.revisions).toHaveLength(50);
    expect(first.revisions[0]?.id).toBe("revision_51");
    expect(first.nextCursor).toBe("revision_02");

    const secondResponse = await GET(
      new Request(`http://local/revisions?cursor=${first.nextCursor}`),
      params,
    );
    const second = (await secondResponse.json()) as {
      revisions: { id: string }[];
      nextCursor: string | null;
    };
    expect(second.revisions.map((row) => row.id)).toEqual(["revision_01", "revision_00"]);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.revisions, ...second.revisions].map((row) => row.id)).size).toBe(52);

    const invalid = await GET(new Request("http://local/revisions?cursor=missing"), params);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "invalid_cursor" });

    const compared = await GET(new Request("http://local/revisions?compareTo=revision_00"), params);
    const comparedBody = (await compared.json()) as {
      revisions: { id: string }[];
      diff: { modified: { collection: string }[] };
    };
    expect(comparedBody.revisions).toHaveLength(50);
    expect(comparedBody.revisions.some((row) => row.id === "revision_00")).toBe(false);
    expect(comparedBody.diff.modified).toContainEqual(
      expect.objectContaining({ collection: "episode" }),
    );
  });

  it("retains named snapshots while rotating only automatic credentials and leaves current objects and media untouched", () => {
    const db = makeDb();
    seedEpisode(db);
    const objectKind = episodeRevisionObjectKind("ep_1");
    for (let version = 0; version < 5; version += 1) {
      db.insert(versionSnapshots)
        .values({
          id: `auto_${version}`,
          projectId: "prj_1",
          objectKind,
          objectId: "ep_1",
          version,
          snapshot: JSON.stringify(snapshot()),
          note: "",
          createdAt: version,
        })
        .run();
    }
    for (const [index, note] of ["director approved", "legal hold"].entries()) {
      db.insert(versionSnapshots)
        .values({
          id: `named_${index}`,
          projectId: "prj_1",
          objectKind,
          objectId: "ep_1",
          version: 10 + index,
          snapshot: JSON.stringify(snapshot()),
          note,
          createdAt: index,
        })
        .run();
    }

    expect(pruneEpisodeRevisionSnapshots(db, "prj_1", "ep_1", 2)).toBe(3);

    const remaining = db.select().from(versionSnapshots).all();
    expect(remaining.filter((row) => row.note === "").map((row) => row.id)).toEqual([
      "auto_3",
      "auto_4",
    ]);
    expect(
      remaining
        .filter((row) => row.note !== "")
        .map((row) => row.note)
        .sort(),
    ).toEqual(["director approved", "legal hold"]);
    expect(db.select().from(scriptEpisodes).get()?.id).toBe("ep_1");
    expect(db.select().from(mediaCandidates).get()?.filePath).toBe("storage/videos/candidate.mp4");
  });

  it("fails fast for invalid negative retention without deleting any credential", () => {
    const db = makeDb();
    seedEpisode(db);
    expect(saveEpisodeRevision(db, context(0), "ep_1", { reason: "save_point" }).ok).toBe(true);
    const before = db.select().from(versionSnapshots).all();

    expect(() => pruneEpisodeRevisionSnapshots(db, "prj_1", "ep_1", -1)).toThrow(RangeError);

    expect(db.select().from(versionSnapshots).all()).toEqual(before);
    expect(db.select().from(scriptEpisodes).get()?.id).toBe("ep_1");
  });

  it("purges revision credentials with the project without foreign-key failures or residual rows", () => {
    const db = makeDb();
    seedEpisode(db);
    expect(saveEpisodeRevision(db, context(0), "ep_1", { reason: "save_point" }).ok).toBe(true);
    db.insert(reviewAnnotations)
      .values({
        id: "ann_1",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        body: "review",
        actor: "user",
        source: "api",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(purgeProject(db, new TaskCenter(db), "prj_1", [])).toMatchObject({ ok: true });

    expect(db.select().from(projects).all()).toHaveLength(0);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
    expect(db.select().from(episodeRevisionHeads).all()).toHaveLength(0);
    expect(db.select().from(reviewAnnotations).all()).toHaveLength(0);
    expect(db.$client.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const residue = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM (
          SELECT project_id FROM version_snapshots WHERE project_id = ?
          UNION ALL SELECT project_id FROM episode_revision_heads WHERE project_id = ?
          UNION ALL SELECT project_id FROM review_annotations WHERE project_id = ?
        )`,
      )
      .get("prj_1", "prj_1", "prj_1") as { count: number };
    expect(residue.count).toBe(0);
  });
});
