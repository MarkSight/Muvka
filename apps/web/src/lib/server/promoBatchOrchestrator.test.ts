import { join } from "node:path";
import {
  createDb,
  projects,
  promoBatchRuns,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  tasks,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { observePromoBatchTaskChange } from "./promoBatchOrchestrator";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "User", passwordHash: "hash", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "p", userId: "usr_1", name: "Promo", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(promoBatchRuns)
    .values({
      id: "batch_1",
      projectId: "p",
      name: "Batch",
      params: { mode: "generate", count: 1 },
      state: "pending",
      stopRequested: false,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptWorkspaces)
    .values({
      id: "ws_clip",
      projectId: "p",
      kind: "clip_plan",
      structured: {
        rows: [
          {
            id: "clip_1",
            title: "First clip",
            narrativeStyleId: "teaser",
            sceneStyleId: "cinematic",
            hookType: "mystery",
            durationSec: 8,
            aspects: ["16:9"],
            castAssetIds: [],
            sceneAssetIds: [],
            newSettingNote: "",
            cta: "Play",
            status: "draft",
          },
        ],
      },
      updatedAt: 1,
    })
    .run();
  db.insert(scriptWorkspaces)
    .values({ id: "ws_skeleton", projectId: "p", kind: "skeleton", content: "seed", updatedAt: 1 })
    .run();
  db.insert(scriptWorkspaces)
    .values({ id: "ws_strategy", projectId: "p", kind: "strategy", content: "plan", updatedAt: 1 })
    .run();
  db.insert(tasks)
    .values({
      id: "tsk_recipe",
      projectId: "p",
      type: "creative_document_generation",
      relatedObject: { kind: "clip_plan", id: "p:clip_plan" },
      model: null,
      description: "recipe",
      state: "succeeded",
      startTime: null,
      endTime: 2,
      failureReason: null,
      retryCount: 0,
      maxRetries: 0,
      payload: {
        target: "clip_plan",
        count: 1,
        existingRowIds: [],
        batchId: "batch_1",
      },
      createdAt: 1,
    })
    .run();
  return db;
}

describe("promo batch runtime orchestration", () => {
  it("commits a generated recipe and queues its episode script with lineage", () => {
    const db = makeDb();
    const taskCenter = new TaskCenter(db);
    const task = db.select().from(tasks).get();
    if (!task) throw new Error("recipe task fixture missing");

    observePromoBatchTaskChange(db, taskCenter, { type: "updated", task });

    const episode = db.select().from(scriptEpisodes).get();
    expect(episode).toBeDefined();
    expect(episode?.structured).toMatchObject({ clipBrief: { batchId: "batch_1" } });
    const next = db
      .select()
      .from(tasks)
      .all()
      .find((candidate) => candidate.id !== "tsk_recipe");
    expect(next).toMatchObject({
      type: "creative_document_generation",
      relatedObject: { kind: "script_episode", id: episode?.id },
      payload: {
        target: "episode_script",
        pipeline: "game_promo_clip",
        batchId: "batch_1",
        clipId: "clip_1",
        scriptEpisodeId: episode?.id,
        stage: "script",
      },
    });
  });
});
