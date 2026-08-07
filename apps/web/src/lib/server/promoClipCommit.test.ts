import { join } from "node:path";
import {
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  users,
} from "@markartland/db";
import type { ClipBrief } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { commitClipPlanRow } from "./dataObjects/scriptEpisodeCommands";

function makeDb(row: ClipBrief) {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "User", passwordHash: "hash", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "p", userId: "usr_1", name: "Promo", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptWorkspaces)
    .values({
      id: "sws_clip",
      projectId: "p",
      kind: "clip_plan",
      structured: { rows: [row] },
      updatedAt: 1,
    })
    .run();
  return db;
}

const row: ClipBrief = {
  id: "row-1",
  title: "The gate opens",
  narrativeStyleId: "teaser",
  sceneStyleId: "cinematic",
  hookType: "mystery",
  durationSec: 15,
  aspects: ["16:9"],
  castAssetIds: [],
  sceneAssetIds: [],
  newSettingNote: "",
  cta: "Play now",
  status: "draft",
};

describe("clip plan commit owner", () => {
  it("snapshots the recipe, marks it committed, and reuses the same episode", () => {
    const db = makeDb(row);
    const first = commitClipPlanRow(db, "p", "row-1");
    expect(first).toMatchObject({ ok: true, reused: false, episode: 1 });
    if (!first.ok) throw new Error("expected first commit to succeed");
    expect(db.select().from(scriptEpisodes).all()).toHaveLength(1);
    expect(db.select().from(scriptEpisodes).get()?.structured).toMatchObject({
      clipBrief: { id: "row-1", status: "committed", scriptEpisodeId: first.episodeId },
    });
    expect(
      db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.id, "sws_clip")).get()
        ?.structured,
    ).toMatchObject({
      rows: [{ id: "row-1", status: "committed", scriptEpisodeId: first.episodeId }],
    });

    expect(commitClipPlanRow(db, "p", "row-1")).toEqual({
      ok: true,
      reused: true,
      episodeId: first.episodeId,
      episode: 1,
    });
    expect(db.select().from(scriptEpisodes).all()).toHaveLength(1);
  });

  it("rejects missing referenced assets before creating an episode", () => {
    const db = makeDb({ ...row, castAssetIds: ["missing"] });
    expect(commitClipPlanRow(db, "p", "row-1")).toEqual({
      ok: false,
      error: "missing_assets",
      ids: ["missing"],
    });
    expect(db.select().from(scriptEpisodes).all()).toHaveLength(0);
  });
});
