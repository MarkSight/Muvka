import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { backfillCandidate, createTrack, replaceTrackKeyframes } from "./dataObjects/trackCommands";

const context = {
  projectId: "prj_camera",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_camera",
};

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_camera", name: "Camera", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: context.projectId,
      userId: "usr_camera",
      name: "Camera",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_camera",
      projectId: context.projectId,
      episode: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values([
      {
        id: "asset_a",
        projectId: context.projectId,
        type: "character",
        name: "A",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "asset_b",
        projectId: context.projectId,
        type: "prop",
        name: "B",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  createTrack(db, context, {
    id: "track_source",
    order: 0,
    scriptEpisodeId: "ep_camera",
    aspectRatio: "16:9",
    resolution: "1080p",
  });
  createTrack(db, context, {
    id: "track_target",
    order: 1,
    scriptEpisodeId: "ep_camera",
    aspectRatio: "9:16",
    resolution: "720p",
  });
  return db;
}

describe("camera keyframe and candidate backfill commands", () => {
  it("replaces only keyframes and preserves first/last-frame relations", () => {
    const db = fixture();
    db.insert(videoTrackReferences)
      .values({
        id: "first_frame",
        projectId: context.projectId,
        videoTrackId: "track_target",
        sourceKind: "asset",
        sourceId: "asset_a",
        role: "first_frame",
        order: 0,
      })
      .run();

    expect(
      replaceTrackKeyframes(db, context, "track_target", [
        { sourceKind: "asset", sourceId: "asset_a", holdSec: 2, segmentNote: "enter" },
        { sourceKind: "asset", sourceId: "asset_b", holdSec: 4, segmentNote: "turn" },
      ]),
    ).toMatchObject({ ok: true, value: { count: 2 } });
    expect(
      db
        .select({ role: videoTrackReferences.role, holdSec: videoTrackReferences.holdSec })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, "track_target"))
        .all(),
    ).toEqual([
      { role: "first_frame", holdSec: null },
      { role: "keyframe", holdSec: 2 },
      { role: "keyframe", holdSec: 4 },
    ]);

    expect(replaceTrackKeyframes(db, context, "track_target", [])).toMatchObject({
      ok: true,
      value: { count: 0 },
    });
    expect(
      db
        .select({ role: videoTrackReferences.role })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, "track_target"))
        .all(),
    ).toEqual([{ role: "first_frame" }]);
  });

  it("backfills a succeeded candidate once, keeps selection unchanged, and warns on format mismatch", () => {
    const db = fixture();
    db.insert(videoCandidates)
      .values({
        id: "candidate_source",
        projectId: context.projectId,
        trackId: "track_source",
        filePath: "storage/source.mp4",
        state: "succeeded",
        durationSec: 5,
        createdAt: 1,
      })
      .run();

    const first = backfillCandidate(db, context, "track_target", "candidate_source");
    expect(first).toMatchObject({
      ok: true,
      value: {
        candidate: { origin: "backfilled", sourceTrackId: "track_source" },
        warning: expect.any(String),
      },
    });
    const second = backfillCandidate(db, context, "track_target", "candidate_source");
    expect(second).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(videoCandidates).all()).toHaveLength(2);
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "track_target")).get()
        ?.selectedCandidateId,
    ).toBeNull();
  });

  it("rejects failed or missing-media candidates", () => {
    const db = fixture();
    db.insert(videoCandidates)
      .values({
        id: "candidate_failed",
        projectId: context.projectId,
        trackId: "track_source",
        state: "failed",
        createdAt: 1,
      })
      .run();

    expect(backfillCandidate(db, context, "track_target", "candidate_failed")).toMatchObject({
      ok: false,
      code: "candidate_not_backfillable",
    });
  });
});
