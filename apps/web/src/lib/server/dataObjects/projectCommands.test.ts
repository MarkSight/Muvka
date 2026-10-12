import { join } from "node:path";
import { createDb, eq, projects, runMigrations, scriptWorkspaces, users } from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import {
  createProject,
  purgeOwnedProject,
  restoreTrashedProject,
  trashProject,
  updateProject,
} from "./projectCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "u1", name: "One", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(users)
    .values({ id: "u2", name: "Two", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  return db;
}
const context = { actor: "user" as const, source: "api" as const, operationId: "op" };

describe("project commands", () => {
  it("regression: 新建项目保存小说回填来源及视频参数（2026-10-05-novel-project-prefill）", () => {
    const db = makeDb();
    const result = createProject(db, context, {
      id: "p_settings",
      userId: "u1",
      name: "山海录",
      intro: "第一行\n第二行",
      projectType: "comic_drama",
      genre: "fantasy",
      artStyle: "2d_chinese_guofeng",
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      imageQuality: "1080p",
    });

    expect(result.ok).toBe(true);
    expect(db.select().from(projects).where(eq(projects.id, "p_settings")).get()).toMatchObject({
      name: "山海录",
      intro: "第一行\n第二行",
      genre: "fantasy",
      artStyle: "2d_chinese_guofeng",
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      imageQuality: "1080p",
    });
  });

  it("atomically creates the project and fixed planning workspaces", () => {
    const db = makeDb();
    const result = createProject(db, context, {
      id: "p1",
      userId: "u1",
      name: "Project",
      projectType: "comic_drama",
    });
    expect(result.ok).toBe(true);
    expect(db.select().from(projects).where(eq(projects.id, "p1")).get()?.userId).toBe("u1");
    expect(
      db
        .select()
        .from(scriptWorkspaces)
        .where(eq(scriptWorkspaces.projectId, "p1"))
        .all()
        .map((row) => row.kind)
        .sort(),
    ).toEqual(["skeleton", "strategy"]);
  });

  it("reuses an unchanged update and rejects another user", () => {
    const db = makeDb();
    createProject(db, context, {
      id: "p1",
      userId: "u1",
      name: "Project",
      projectType: "comic_drama",
    });
    const same = updateProject(db, context, "u1", "p1", { name: "Project" });
    expect(same.ok && same.reused).toBe(true);
    expect(updateProject(db, context, "u2", "p1", { name: "Stolen" }).ok).toBe(false);
  });

  it("旁白音色只能经专用命令设定，通用项目补丁里的该字段被忽略", () => {
    const db = makeDb();
    createProject(db, context, { id: "p1", userId: "u1", name: "P", projectType: "comic_drama" });
    const read = () => db.select().from(projects).where(eq(projects.id, "p1")).get()!;
    expect(read().narratorVoiceProfileId).toBeNull();
    updateProject(db, context, "u1", "p1", { narratorVoiceProfileId: "vp_x", name: "Renamed" });
    expect(read().narratorVoiceProfileId).toBeNull();
    expect(read().name).toBe("Renamed");
  });

  it("delegates trash, restore and purge while preserving ownership", () => {
    const db = makeDb();
    const center = new TaskCenter(db, { pollMs: 100000 });
    createProject(db, context, {
      id: "p1",
      userId: "u1",
      name: "Project",
      projectType: "comic_drama",
    });
    expect(trashProject(db, center, "u2", "p1").ok).toBe(false);
    expect(trashProject(db, center, "u1", "p1").ok).toBe(true);
    expect(
      db.select().from(projects).where(eq(projects.id, "p1")).get()!.deletedAt,
    ).toBeGreaterThan(0);
    expect(restoreTrashedProject(db, "u1", "p1").ok).toBe(true);
    expect(purgeOwnedProject(db, center, "u1", "p1", []).ok).toBe(true);
    expect(db.select().from(projects).where(eq(projects.id, "p1")).get()).toBeUndefined();
  });
});
