import { join } from "node:path";
import { createDb, runMigrations, tasks } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { estimateTaskDuration } from "./taskDurationEstimate";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function insertSucceededTask(
  db: ReturnType<typeof makeDb>,
  id: string,
  projectId: string,
  durationMs: number,
  endTime: number,
  type = "video_generation",
) {
  db.insert(tasks)
    .values({
      id,
      projectId,
      type,
      state: "succeeded",
      startTime: endTime - durationMs,
      endTime,
      payload: {},
      createdAt: endTime,
    })
    .run();
}

describe("estimateTaskDuration", () => {
  it("uses the project's recent succeeded samples when there are enough", () => {
    const db = makeDb();
    insertSucceededTask(db, "tsk_1", "prj_1", 10, 100);
    insertSucceededTask(db, "tsk_2", "prj_1", 20, 200);
    insertSucceededTask(db, "tsk_3", "prj_1", 30, 300);
    insertSucceededTask(db, "tsk_other", "prj_2", 1000, 400);

    expect(estimateTaskDuration(db, "prj_1", "video_generation")).toEqual({
      source: "project",
      sampleSize: 3,
      p50Ms: 20,
      p90Ms: 30,
    });
  });

  it("falls back to global history when project samples are insufficient", () => {
    const db = makeDb();
    insertSucceededTask(db, "tsk_project_1", "prj_1", 20, 100);
    insertSucceededTask(db, "tsk_project_2", "prj_1", 40, 200);
    insertSucceededTask(db, "tsk_other", "prj_2", 60, 300);

    expect(estimateTaskDuration(db, "prj_1", "video_generation")).toEqual({
      source: "global",
      sampleSize: 3,
      p50Ms: 40,
      p90Ms: 60,
    });
  });

  it("returns an explicit insufficient-data result instead of inventing an ETA", () => {
    const db = makeDb();
    insertSucceededTask(db, "tsk_1", "prj_1", 10, 100);
    insertSucceededTask(db, "tsk_2", "prj_2", 20, 200);

    expect(estimateTaskDuration(db, "prj_1", "video_generation")).toEqual({
      source: "insufficient_data",
    });
  });
});
