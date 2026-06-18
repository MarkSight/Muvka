import { join } from "node:path";
import {
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { repairStoryboardRows, upsertStoryboardRowBySlot } from "./storyboardsMaintenance";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedEpisode(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({
      id: "usr_1",
      name: "User",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "EP1",
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("storyboard row maintenance", () => {
  it("upserts generated rows by episode scene and order when no id is supplied", () => {
    const db = makeDb();
    seedEpisode(db);

    const first = upsertStoryboardRowBySlot(db, {
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      trackId: null,
      visualPrompt: "旧提示词",
      videoDesc: { visual: "旧提示词" },
      relatedAssetIds: [],
      subtitle: "",
      timestamp: 10,
    });
    const second = upsertStoryboardRowBySlot(db, {
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 5,
      trackId: null,
      visualPrompt: "新提示词",
      videoDesc: { visual: "新提示词" },
      relatedAssetIds: [],
      subtitle: "新台词",
      timestamp: 20,
    });

    const rows = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "sep_1"))
      .all();
    expect(second.id).toBe(first.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.id,
      durationSec: 5,
      visualPrompt: "新提示词",
      subtitle: "新台词",
      createdAt: 10,
      updatedAt: 20,
    });
  });

  it("repairs object-string prompts and removes duplicate storyboard slots", () => {
    const db = makeDb();
    seedEpisode(db);
    db.insert(storyboards)
      .values([
        {
          id: "sb_old",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          durationSec: 3,
          visualPrompt: "旧提示词",
          videoDesc: { visual: "旧提示词" },
          relatedAssetIds: [],
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: "sb_new",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          durationSec: 5,
          visualPrompt: "[object Object]",
          videoDesc: { visual: "新提示词", characterAction: "新动作" },
          relatedAssetIds: [],
          createdAt: 20,
          updatedAt: 20,
        },
      ])
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_old",
        projectId: "prj_1",
        storyboardId: "sb_old",
        assetId: "ast_old",
        assetKind: "asset",
        order: 0,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        storyboardId: "sb_old",
        order: 0,
        prompt: "",
        durationSec: 3,
        state: "idle",
        createdAt: 10,
        updatedAt: 10,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: "vts_old",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        storyboardId: "sb_old",
        order: 0,
      })
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_old",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "storyboard_image",
        sourceId: "sb_old",
        role: "first_frame",
        order: 0,
      })
      .run();

    const result = repairStoryboardRows(db);

    expect(result).toEqual({ repairedPrompts: 1, removedDuplicates: 1 });
    const rows = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "sep_1"))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "sb_new", visualPrompt: "新提示词" });
    // The legacy video_tracks.storyboardId pointer must be repointed onto the
    // surviving row, never left dangling at the deleted duplicate.
    expect(db.select({ storyboardId: videoTracks.storyboardId }).from(videoTracks).all()).toEqual([
      { storyboardId: "sb_new" },
    ]);
    expect(
      db.select().from(storyboardAssets).where(eq(storyboardAssets.storyboardId, "sb_old")).all(),
    ).toEqual([]);
    expect(
      db
        .select()
        .from(videoTrackStoryboards)
        .where(
          and(
            eq(videoTrackStoryboards.storyboardId, "sb_old"),
            eq(videoTrackStoryboards.projectId, "prj_1"),
          ),
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .select()
        .from(videoTrackReferences)
        .where(
          and(
            eq(videoTrackReferences.sourceId, "sb_old"),
            eq(videoTrackReferences.projectId, "prj_1"),
          ),
        )
        .all(),
    ).toEqual([]);
  });
});
