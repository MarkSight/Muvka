import { join } from "node:path";
import {
  createDb,
  productionRuns,
  productionEvents,
  productionOperations,
  productionBudgetEvents,
  projects,
  users,
  runMigrations,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { moveProjectToTrash, purgeProject, restoreProject } from "./projectDeletion";
import { readRunView } from "./productionRunReadModel";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users)
    .values({ id: "u", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "Legacy", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(productionRuns)
    .values({
      id: "r",
      projectId: "p",
      scenario: "comic_drama",
      planId: "plan",
      planRevision: 1,
      status: "running",
      executionMode: "auto",
      expectedDeliverables: ["delivery"],
      requestId: "start",
      requestHash: "start",
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return { db, center: new TaskCenter(db) };
}

describe("production project lifecycle", () => {
  it("read-only recovery does not create events, operations or budget vouchers", () => {
    const { db } = fixture();
    expect(readRunView(db, "r").ok).toBe(true);
    expect(readRunView(db, "r").ok).toBe(true);
    expect(db.select().from(productionEvents).all()).toEqual([]);
    expect(db.select().from(productionOperations).all()).toEqual([]);
    expect(db.select().from(productionBudgetEvents).all()).toEqual([]);
  });
  it("cancels production before cancelling tasks and keeps it cancelled on restore", () => {
    const { db, center } = fixture();
    moveProjectToTrash(db, center, "p", []);
    expect(db.select().from(productionRuns).get()?.status).toBe("cancelled");
    restoreProject(db, "p");
    expect(db.select().from(productionRuns).get()?.status).toBe("cancelled");
  });
  it("purges production child rows along with the project", () => {
    const { db, center } = fixture();
    db.insert(productionEvents)
      .values({
        id: "e",
        projectId: "p",
        runId: "r",
        seq: 1,
        type: "run_started",
        payload: {},
        createdAt: 1,
      })
      .run();
    db.insert(productionBudgetEvents)
      .values({
        id: "b",
        projectId: "p",
        runId: "r",
        type: "authorization",
        currency: "USD",
        amountMinor: 100,
        eventKey: "authorization",
        createdAt: 1,
      })
      .run();
    purgeProject(db, center, "p", []);
    expect(db.select().from(productionRuns).all()).toEqual([]);
    expect(db.select().from(productionEvents).all()).toEqual([]);
    expect(db.select().from(productionBudgetEvents).all()).toEqual([]);
  });
});
