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
