import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { CanvasNodeCreationError, createConnectedCanvasNode } from "./canvasNodes";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      prompt: "identity prompt",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("connected canvas node creation", () => {
  it("regression: creates a variation and persists its empty-drop position atomically（2026-06-21）", () => {
    const db = makeDb();
    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "asset", id: "ast_1" },
      nodeType: "derived",
      name: "Night look",
      variationKind: "time_of_day",
      position: { x: 300, y: 140 },
    });

    const row = db.select().from(derivedAssets).where(eq(derivedAssets.id, result.nodeId)).get();
    const layout = db.select().from(episodeProductionWorkspaces).get()?.structured;
    expect(row).toMatchObject({
      baseAssetId: "ast_1",
      name: "Night look",
      kind: "time_of_day",
      prompt: "identity prompt",
    });
    expect(layout?.positions).toMatchObject({ [`da:${result.nodeId}`]: { x: 300, y: 140 } });
  });

  it("creates a storyboard, its required track projection, joins and positions in one transaction", () => {
    const db = makeDb();
    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "asset", id: "ast_1" },
      nodeType: "storyboard",
      position: { x: 420, y: 220 },
    });

    const board = db.select().from(storyboards).where(eq(storyboards.id, result.nodeId)).get();
    const assetLink = db.select().from(storyboardAssets).get();
    const track = db.select().from(videoTracks).get();
    const trackLink = db.select().from(videoTrackStoryboards).get();
    const positions = db.select().from(episodeProductionWorkspaces).get()?.structured.positions;
    expect(board?.relatedAssetIds).toEqual(["ast_1"]);
    expect(assetLink).toMatchObject({ storyboardId: result.nodeId, assetId: "ast_1" });
    expect(track).toMatchObject({ storyboardId: result.nodeId, scriptEpisodeId: "ep_1" });
    expect(trackLink).toMatchObject({ videoTrackId: track?.id, storyboardId: result.nodeId });
    expect(positions).toMatchObject({
      [`sb:${result.nodeId}`]: { x: 420, y: 220 },
      [`tr:${track?.id}`]: { x: 740, y: 220 },
    });
  });

  it("creates a forward storyboard-to-track node and relation", () => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        episode: 1,
        order: 0,
        durationSec: 4,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "storyboard", id: "sb_1" },
      nodeType: "track",
      position: { x: 800, y: 180 },
    });

    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, result.nodeId)).get(),
    ).toMatchObject({ storyboardId: "sb_1", durationSec: 4 });
    expect(db.select().from(videoTrackStoryboards).get()).toMatchObject({
      videoTrackId: result.nodeId,
      storyboardId: "sb_1",
    });
  });

  it("rejects reverse or incompatible creation without leaving rows", () => {
    const db = makeDb();
    expect(() =>
      createConnectedCanvasNode(db, {
        projectId: "prj_1",
        episodeId: "ep_1",
        source: { kind: "asset", id: "ast_1" },
        nodeType: "track",
        position: { x: 1, y: 2 },
      }),
    ).toThrowError(CanvasNodeCreationError);
    expect(db.select().from(videoTracks).all()).toEqual([]);
    expect(db.select().from(episodeProductionWorkspaces).all()).toEqual([]);
  });
});
