import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  mediaCandidates,
  projects,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { deleteAssetRows, deleteStoryboardRows, deleteVideoTrackRows } from "./mediaMutations";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function seedGraph(db: ReturnType<typeof makeDb>) {
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "A",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(derivedAssets)
    .values({
      id: "das_1",
      projectId: "prj_1",
      baseAssetId: "ast_1",
      kind: "outfit",
      name: "A2",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({ id: "sb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      order: 0,
      storyboardId: "sb_1",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboardAssets)
    .values([
      {
        id: "sba_1",
        projectId: "prj_1",
        storyboardId: "sb_1",
        assetId: "ast_1",
        assetKind: "asset",
        order: 0,
      },
      {
        id: "sba_2",
        projectId: "prj_1",
        storyboardId: "sb_1",
        assetId: "das_1",
        assetKind: "derived_asset",
        order: 1,
      },
    ])
    .run();
  db.update(storyboards)
    .set({ relatedAssetIds: ["ast_1", "das_1"] })
    .where(eq(storyboards.id, "sb_1"))
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: "vts_1",
      projectId: "prj_1",
      videoTrackId: "trk_1",
      storyboardId: "sb_1",
      order: 0,
    })
    .run();
  db.insert(videoTrackReferences)
    .values([
      {
        id: "vtr_1",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "asset",
        sourceId: "ast_1",
        order: 0,
      },
      {
        id: "vtr_2",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "derived_asset",
        sourceId: "das_1",
        order: 1,
      },
      {
        id: "vtr_3",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "storyboard_image",
        sourceId: "sb_1",
        order: 2,
      },
    ])
    .run();
  db.insert(mediaCandidates)
    .values([
      {
        id: "mcd_1",
        projectId: "prj_1",
        targetKind: "asset",
        targetId: "ast_1",
        mediaKind: "image",
        state: "succeeded",
        selected: true,
        createdAt: 1,
      },
      {
        id: "mcd_2",
        projectId: "prj_1",
        targetKind: "derived_asset",
        targetId: "das_1",
        mediaKind: "image",
        state: "succeeded",
        selected: true,
        createdAt: 1,
      },
      {
        id: "mcd_3",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "audio",
        state: "succeeded",
        selected: true,
        createdAt: 1,
      },
    ])
    .run();
  db.insert(videoCandidates)
    .values({ id: "cnd_1", projectId: "prj_1", trackId: "trk_1", state: "succeeded", createdAt: 1 })
    .run();
}

describe("media deletion boundary", () => {
  it("cancels active work and removes an asset graph exactly once", () => {
    const db = makeDb();
    seedGraph(db);
    const tasks = new TaskCenter(db);
    const task = tasks.create({
      projectId: "prj_1",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: "ast_1" },
    });

    expect(deleteAssetRows(db, "prj_1", ["ast_1"], tasks)).toBe(1);
    expect(deleteAssetRows(db, "prj_1", ["ast_1"], tasks)).toBe(0);
    expect(tasks.get(task.id)?.state).toBe("cancelled");
    expect(db.select().from(assets).all()).toHaveLength(0);
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
    expect(db.select().from(storyboardAssets).all()).toHaveLength(0);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .map((row) => row.id),
    ).toEqual(["mcd_3"]);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.relatedAssetIds,
    ).toEqual([]);
    expect(
      db
        .select()
        .from(videoTrackReferences)
        .all()
        .map((row) => row.id),
    ).toEqual(["vtr_3"]);
  });

  it("cleans storyboard and track dependents and remains repeatable", () => {
    const db = makeDb();
    seedGraph(db);

    expect(deleteStoryboardRows(db, "prj_1", ["sb_1"])).toBe(1);
    expect(deleteStoryboardRows(db, "prj_1", ["sb_1"])).toBe(0);
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(0);
    expect(
      db.select().from(mediaCandidates).where(eq(mediaCandidates.targetId, "sb_1")).all(),
    ).toHaveLength(0);
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()?.storyboardId,
    ).toBeNull();

    expect(deleteVideoTrackRows(db, "prj_1", ["trk_1"])).toBe(1);
    expect(deleteVideoTrackRows(db, "prj_1", ["trk_1"])).toBe(0);
    expect(db.select().from(videoTracks).all()).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
    expect(db.select().from(videoTrackReferences).all()).toHaveLength(0);
  });
});
