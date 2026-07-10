import { join } from "node:path";
import {
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  users,
  versionSnapshots,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./documentCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function context(projectId = "prj_1", expectedVersion?: number) {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `op_${projectId}_${expectedVersion ?? "create"}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}

describe("versioned document commands", () => {
  it("snapshots and compare-and-swaps a project workspace", () => {
    const db = makeDb();
    db.insert(scriptWorkspaces)
      .values({ id: "sws_1", projectId: "prj_1", kind: "skeleton", content: "old", updatedAt: 1 })
      .run();

    const result = saveScriptWorkspace(db, context("prj_1", 0), {
      kind: "skeleton",
      content: "new",
      structured: { title: "v2" },
      note: "edit",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.version).toBe(1);
    expect(result.value.content).toBe("new");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
    expect(JSON.parse(db.select().from(versionSnapshots).get()?.snapshot ?? "{}")).toEqual({
      content: "old",
      structured: {},
    });

    const stale = saveScriptWorkspace(db, context("prj_1", 0), {
      kind: "skeleton",
      content: "stale",
    });
    expect(stale).toMatchObject({ ok: false, code: "version_conflict", retryable: true });
    expect(db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.id, "sws_1")).get()?.content).toBe(
      "new",
    );
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
  });

  it("creates and versions a script episode", () => {
    const db = makeDb();
    const created = saveScriptEpisode(db, context(), {
      id: "sep_1",
      episode: 1,
      name: "Episode 1",
      content: "draft",
    });
    expect(created).toMatchObject({ ok: true, version: 0 });

    const updated = saveScriptEpisode(db, context("prj_1", 0), {
      id: "sep_1",
      episode: 1,
      name: "Episode 1",
      content: "final",
      note: "agent edit",
    });
    expect(updated).toMatchObject({ ok: true, version: 1 });
    expect(db.select().from(versionSnapshots).get()?.objectKind).toBe("script_episode");
  });

  it("creates and versions an episode workspace", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_1",
        projectId: "prj_1",
        episode: 1,
        name: "Episode 1",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const created = saveEpisodeWorkspace(db, context(), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "draft",
    });
    expect(created).toMatchObject({ ok: true, version: 0 });

    const unchanged = saveEpisodeWorkspace(db, context("prj_1", 0), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "draft",
    });
    expect(unchanged).toMatchObject({ ok: true, version: 0, reused: true });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);

    const updated = saveEpisodeWorkspace(db, context("prj_1", 0), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "final",
    });
    expect(updated).toMatchObject({ ok: true, version: 1 });
    expect(db.select().from(episodeProductionWorkspaces).get()?.content).toBe("final");
  });

  it("rejects stale and cross-project writes without side effects", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_1",
        projectId: "prj_1",
        episode: 1,
        name: "Episode 1",
        content: "draft",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(
      saveScriptEpisode(db, context("prj_2", 0), {
        id: "sep_1",
        episode: 1,
        name: "Wrong project",
        content: "bad",
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_1")).get()?.content).toBe(
      "draft",
    );
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
  });
});
