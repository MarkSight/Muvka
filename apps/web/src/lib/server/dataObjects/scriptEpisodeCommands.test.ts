import { join } from "node:path";
import {
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { deleteScriptEpisodes } from "./scriptEpisodeCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(scriptEpisodes)
      .values({
        id: `sep_${id}`,
        projectId: id,
        episode: 1,
        name: "EP1",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  return db;
}

const context = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_delete",
};

describe("script episode deletion owner", () => {
  it("deletes owned dependents and detaches durable production rows atomically", () => {
    const db = makeDb();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        kind: "shooting_plan",
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        assetId: "ast_1",
        createdAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "stb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(deleteScriptEpisodes(db, context, ["sep_prj_1", "sep_prj_2"])).toMatchObject({
      ok: true,
      value: { count: 1, deletedIds: ["sep_prj_1"] },
    });
    expect(db.select().from(episodeProductionWorkspaces).all()).toHaveLength(0);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "stb_1")).get()?.scriptEpisodeId,
    ).toBeNull();
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()?.scriptEpisodeId,
    ).toBeNull();
    expect(
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_prj_2")).get(),
    ).toBeTruthy();
  });

  it("is idempotent when the episode is already absent", () => {
    const db = makeDb();
    expect(deleteScriptEpisodes(db, context, ["missing"])).toMatchObject({
      ok: true,
      value: { count: 0, deletedIds: [] },
      changes: [],
    });
  });
});
