import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  runMigrations,
  storyboards,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  adoptTrackCandidate,
  clampTrackDurationSec,
  clampTracksDurationToModel,
  createTrack,
  deleteTracks,
  repairSelectedVideoTrackStates,
  replaceTrackReferences,
  replaceTrackStoryboards,
  updateTrack,
  upsertLastFrameReference,
} from "./trackCommands";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"])
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  db.insert(storyboards)
    .values([
      { id: "stb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 },
      { id: "stb_2", projectId: "prj_1", order: 1, createdAt: 1, updatedAt: 1 },
      { id: "stb_foreign", projectId: "prj_2", order: 0, createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        createdAt: 1,
        updatedAt: 1,
      },
      { id: "aud_1", projectId: "prj_1", type: "audio", name: "Voice", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  createTrack(
    db,
    { projectId: "prj_1", actor: "user", source: "api", operationId: "op_create" },
    { id: "trk_1", order: 0 },
  );
  return db;
}
const context = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_track",
};
const taskContext = { ...context, actor: "worker" as const, source: "task" as const };

describe("track relation commands", () => {
  it("rejects a stale candidate before replacing the last-frame reference", () => {
    const db = fixture();
    db.insert(videoCandidates)
      .values([
        {
          id: "cnd_old",
          trackId: "trk_1",
          projectId: "prj_1",
          state: "succeeded",
          filePath: "storage/videos/old.mp4",
          inputFingerprint: "old-fingerprint",
          durationSec: 1,
          createdAt: 1,
        },
        {
          id: "cnd_new",
          trackId: "trk_1",
          projectId: "prj_1",
          state: "succeeded",
          filePath: "storage/videos/new.mp4",
          inputFingerprint: "new-fingerprint",
          durationSec: 1,
          createdAt: 2,
        },
      ])
      .run();

    expect(
      upsertLastFrameReference(db, context, "trk_1", {
        artifactPath: "storage/videos/old-last-frame.png",
        sourceCandidateId: "cnd_old",
        sourceFingerprint: "old-fingerprint",
      }),
    ).toMatchObject({ ok: false, code: "version_conflict" });
    expect(
      db
        .select()
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.role, "last_frame"))
        .all(),
    ).toEqual([]);
  });

  it("deduplicates and reorders storyboard membership with legacy projection", () => {
    const db = fixture();
    expect(
      replaceTrackStoryboards(db, context, "trk_1", ["stb_2", "stb_1", "stb_2"]),
    ).toMatchObject({ ok: true, value: { count: 2 } });
    expect(
      db
        .select({
          storyboardId: videoTrackStoryboards.storyboardId,
          order: videoTrackStoryboards.order,
        })
        .from(videoTrackStoryboards)
        .orderBy(asc(videoTrackStoryboards.order))
        .all(),
    ).toEqual([
      { storyboardId: "stb_2", order: 0 },
      { storyboardId: "stb_1", order: 1 },
    ]);
    expect(db.select().from(videoTracks).get()?.storyboardId).toBe("stb_2");
  });

  it("supports empty replace and rejects foreign storyboard endpoints", () => {
    const db = fixture();
    replaceTrackStoryboards(db, context, "trk_1", ["stb_1"]);
    expect(replaceTrackStoryboards(db, context, "trk_1", ["stb_foreign"])).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(1);
    expect(replaceTrackStoryboards(db, context, "trk_1", [])).toMatchObject({
      ok: true,
      value: { count: 0 },
    });
    expect(db.select().from(videoTracks).get()?.storyboardId).toBeNull();
  });

  it("rolls back storyboard relation replacement when an insert fails", () => {
    const db = fixture();
    replaceTrackStoryboards(db, context, "trk_1", ["stb_1"]);
    db.$client.exec(`
      CREATE TRIGGER fail_second_storyboard_relation
      BEFORE INSERT ON video_track_storyboards
      WHEN NEW.ord = 1
      BEGIN
        SELECT RAISE(ABORT, 'test relation failure');
      END;
    `);

    expect(() => replaceTrackStoryboards(db, context, "trk_1", ["stb_1", "stb_2"])).toThrow(
      "test relation failure",
    );
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(1);
    expect(db.select().from(videoTracks).get()?.storyboardId).toBe("stb_1");
  });

  it("projects ordered visual and audio references", () => {
    const db = fixture();
    expect(
      replaceTrackReferences(db, context, "trk_1", [
        { sourceKind: "audio", sourceId: "aud_1", role: "voice" },
        { sourceKind: "asset", sourceId: "ast_1" },
        { sourceKind: "asset", sourceId: "ast_1" },
      ]),
    ).toMatchObject({ ok: true, value: { count: 2 } });
    expect(db.select().from(videoTracks).get()).toMatchObject({
      referenceAssetIds: ["ast_1"],
      audioAssetIds: ["aud_1"],
    });
    expect(db.select().from(videoTrackReferences).all()).toHaveLength(2);
  });

  it("rolls back reference replacement when an insert fails", () => {
    const db = fixture();
    replaceTrackReferences(db, context, "trk_1", [{ sourceKind: "asset", sourceId: "ast_1" }]);
    db.$client.exec(`
      CREATE TRIGGER fail_second_track_reference
      BEFORE INSERT ON video_track_references
      WHEN NEW.ord = 1
      BEGIN
        SELECT RAISE(ABORT, 'test relation failure');
      END;
    `);

    expect(() =>
      replaceTrackReferences(db, context, "trk_1", [
        { sourceKind: "asset", sourceId: "ast_1" },
        { sourceKind: "audio", sourceId: "aud_1" },
      ]),
    ).toThrow("test relation failure");
    expect(db.select().from(videoTrackReferences).all()).toHaveLength(1);
    expect(db.select().from(videoTracks).get()).toMatchObject({
      referenceAssetIds: ["ast_1"],
      audioAssetIds: [],
    });
  });

  it("rejects direct API candidate selection and preserves the candidate", () => {
    const db = fixture();
    db.insert(videoCandidates)
      .values({
        id: "candidate_1",
        projectId: "prj_1",
        trackId: "trk_1",
        filePath: "storage/videos/candidate-1.mp4",
        state: "succeeded",
        createdAt: 1,
      })
      .run();

    expect(updateTrack(db, context, "trk_1", { selectedCandidateId: "candidate_1" })).toMatchObject(
      {
        ok: false,
        code: "invalid_transition",
      },
    );
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBeNull();
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);

    expect(
      updateTrack(db, taskContext, "trk_1", { selectedCandidateId: "candidate_1" }),
    ).toMatchObject({
      ok: true,
    });
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBe("candidate_1");
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
  });

  it("recovers a failed track when a playable candidate is selected", () => {
    const db = fixture();
    db.update(videoTracks)
      .set({ state: "failed", failureReason: "remote provider unavailable" })
      .run();
    db.insert(videoCandidates)
      .values({
        id: "candidate_recovery",
        projectId: "prj_1",
        trackId: "trk_1",
        filePath: "storage/videos/recovered.mp4",
        state: "succeeded",
        createdAt: 1,
      })
      .run();

    expect(
      updateTrack(db, taskContext, "trk_1", { selectedCandidateId: "candidate_recovery" }),
    ).toMatchObject({
      ok: true,
      value: {
        state: "succeeded",
        failureReason: null,
        selectedCandidateId: "candidate_recovery",
      },
    });
  });

  it("repairs persisted failed selections through the command owner", () => {
    const db = fixture();
    db.update(videoTracks)
      .set({
        state: "failed",
        failureReason: "stale failure",
        selectedCandidateId: "candidate_existing",
      })
      .run();
    db.insert(videoCandidates)
      .values({
        id: "candidate_existing",
        projectId: "prj_1",
        trackId: "trk_1",
        filePath: "storage/videos/existing.mp4",
        state: "succeeded",
        createdAt: 1,
      })
      .run();

    expect(repairSelectedVideoTrackStates(db)).toBe(1);
    expect(db.select().from(videoTracks).get()).toMatchObject({
      state: "succeeded",
      failureReason: null,
      selectedCandidateId: "candidate_existing",
    });
    expect(repairSelectedVideoTrackStates(db)).toBe(0);
  });

  it("delegates deletion and relation cleanup to mediaMutations", () => {
    const db = fixture();
    replaceTrackStoryboards(db, context, "trk_1", ["stb_1"]);
    replaceTrackReferences(db, context, "trk_1", [{ sourceKind: "asset", sourceId: "ast_1" }]);
    expect(deleteTracks(db, context, ["trk_1"])).toMatchObject({ ok: true, value: { count: 1 } });
    expect(db.select().from(videoTracks).all()).toHaveLength(0);
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(0);
    expect(db.select().from(videoTrackReferences).all()).toHaveLength(0);
  });

  it("把低于模型下限的轨道时长夹到最短值并返回调整", () => {
    const db = fixture();
    updateTrack(db, context, "trk_1", { durationSec: 4 });
    const adjustments = clampTracksDurationToModel(db, context, [
      { trackId: "trk_1", minSec: 5, maxSec: 15 },
    ]);
    expect(adjustments).toEqual([{ trackId: "trk_1", fromSec: 4, toSec: 5 }]);
    expect(db.select().from(videoTracks).get()).toMatchObject({ durationSec: 5 });
  });

  it("高于模型上限同样夹取，范围内的轨道不变也不报告", () => {
    const db = fixture();
    updateTrack(db, context, "trk_1", { durationSec: 20 });
    expect(
      clampTracksDurationToModel(db, context, [{ trackId: "trk_1", minSec: 5, maxSec: 15 }]),
    ).toEqual([{ trackId: "trk_1", fromSec: 20, toSec: 15 }]);
    expect(
      clampTracksDurationToModel(db, context, [{ trackId: "trk_1", minSec: 5, maxSec: 15 }]),
    ).toEqual([]);
  });

  it("clampTrackDurationSec 在上下限之间取值", () => {
    expect(clampTrackDurationSec(4, { minSec: 5, maxSec: 15 })).toBe(5);
    expect(clampTrackDurationSec(9, { minSec: 5, maxSec: 15 })).toBe(9);
    expect(clampTrackDurationSec(99, { minSec: 5, maxSec: 15 })).toBe(15);
  });
});

describe("adoptTrackCandidate (F-106)", () => {
  function withCandidates() {
    const db = fixture();
    db.insert(videoCandidates)
      .values([
        {
          id: "candidate_ok",
          projectId: "prj_1",
          trackId: "trk_1",
          filePath: "storage/videos/ok.mp4",
          state: "succeeded",
          createdAt: 1,
        },
        {
          id: "candidate_failed",
          projectId: "prj_1",
          trackId: "trk_1",
          filePath: null,
          state: "failed",
          createdAt: 2,
        },
      ])
      .run();
    return db;
  }
  const basis = { kind: "manual_gate_decision" as const, reviewerId: "usr_1", reason: "eyeballed" };

  it("selects the candidate only with a recorded basis, while the api guard stays closed", () => {
    const db = withCandidates();
    // 守卫未放开：同样的人工选择经 updateTrack（api 来源）仍被拒。
    expect(
      updateTrack(db, context, "trk_1", { selectedCandidateId: "candidate_ok" }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBeNull();

    const adopted = adoptTrackCandidate(db, context, "trk_1", "candidate_ok", basis);
    expect(adopted).toMatchObject({ ok: true });
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBe("candidate_ok");
    // 采用后轨道可导出：状态被推到成功。
    expect(db.select().from(videoTracks).get()?.state).toBe("succeeded");
  });

  it("refuses a basis without reviewer or reason, and a non-user actor", () => {
    const db = withCandidates();
    expect(
      adoptTrackCandidate(db, context, "trk_1", "candidate_ok", {
        kind: "manual_gate_decision",
        reviewerId: "usr_1",
        reason: "  ",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(adoptTrackCandidate(db, taskContext, "trk_1", "candidate_ok", basis)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBeNull();
  });

  it("rejects candidates that are not succeeded or do not belong to the track", () => {
    const db = withCandidates();
    expect(adoptTrackCandidate(db, context, "trk_1", "candidate_failed", basis)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(adoptTrackCandidate(db, context, "trk_1", "candidate_missing", basis)).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(
      adoptTrackCandidate(db, { ...context, projectId: "prj_2" }, "trk_1", "candidate_ok", basis),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBeNull();
  });
});

describe("track prompt write boundary stores id tokens (D-610)", () => {
  it("createTrack and updateTrack store ids for unique names; references prefer the track's own assets", () => {
    const db = fixture();
    db.insert(assets)
      .values([
        {
          id: "ast_a",
          projectId: "prj_1",
          type: "character",
          name: "Twin",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_b",
          projectId: "prj_1",
          type: "character",
          name: "Twin",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    const created = createTrack(db, context, {
      id: "trk_2",
      order: 1,
      prompt: "@[asset:Hero] 对话",
    });
    expect(created).toMatchObject({ ok: true, value: { prompt: "@[asset:ast_1] 对话" } });

    const ambiguous = updateTrack(db, context, "trk_1", { prompt: "@[asset:Twin] 登场" });
    expect(ambiguous).toMatchObject({
      ok: true,
      details: { mentionIssues: { ambiguous: ["Twin"] } },
    });
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()?.prompt).toBe(
      "@[asset:Twin] 登场",
    );

    db.insert(videoTrackReferences)
      .values({
        id: "vtr_1",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "asset",
        sourceId: "ast_b",
        role: "reference_image",
        order: 0,
      })
      .run();
    updateTrack(db, context, "trk_1", { prompt: "@[asset:Twin] 登场，@[asset:Hero]" });
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()?.prompt).toBe(
      "@[asset:ast_b] 登场，@[asset:ast_1]",
    );
  });
});
