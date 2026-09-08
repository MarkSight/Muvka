import { join } from "node:path";
import {
  createDb,
  modelBindings,
  projects,
  providerConfigs,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { retryFailedBatch, retryTaskWithCurrentModel } from "./taskRetry";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("retryTaskWithCurrentModel", () => {
  it("refreshes a stale text model before retrying a failed task", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "pcf_lmstudio",
          providerId: "lmstudio",
          enabled: false,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "lmstudio",
        modelName: "qwen3-local",
      })
      .run();
    db.insert(tasks)
      .values([
        {
          id: "tsk_1",
          projectId: "prj_1",
          type: "story_bible_generation",
          relatedObject: { kind: "novel", id: "nvl_1" },
          model: "lmstudio::qwen3-local",
          description: "Generate story bible",
          state: "failed",
          startTime: 1,
          endTime: 2,
          failureReason: "No enabled text model",
          retryCount: 0,
          maxRetries: 2,
          payload: {},
          createdAt: 1,
        },
        {
          id: "tsk_feature",
          projectId: "prj_1",
          type: "asset_feature_extraction",
          relatedObject: { kind: "asset", id: "ast_1" },
          model: "lmstudio::qwen3-local",
          description: "Extract asset feature card",
          state: "failed",
          startTime: 1,
          endTime: 2,
          failureReason: "No enabled text model",
          retryCount: 0,
          maxRetries: 2,
          payload: {},
          createdAt: 1,
        },
      ])
      .run();

    const retried = retryTaskWithCurrentModel(db, new TaskCenter(db), "tsk_1");

    expect(retried?.state).toBe("pending");
    expect(retried?.model).toBe("deepseek::deepseek-v4-flash");

    const retriedFeature = retryTaskWithCurrentModel(db, new TaskCenter(db), "tsk_feature");
    expect(retriedFeature?.state).toBe("pending");
    expect(retriedFeature?.model).toBe("deepseek::deepseek-v4-flash");
  });

  it("refreshes a usable old text model to the current project default on retry", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "pcf_lmstudio",
          providerId: "lmstudio",
          enabled: true,
          inputValues: {},
          enabledModels: ["qwen3-local"],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(tasks)
      .values({
        id: "tsk_1",
        projectId: "prj_1",
        type: "story_bible_generation",
        relatedObject: { kind: "novel", id: "nvl_1" },
        model: "lmstudio::qwen3-local",
        description: "Generate story bible",
        state: "failed",
        startTime: 1,
        endTime: 2,
        failureReason: "old failure",
        retryCount: 0,
        maxRetries: 2,
        payload: {},
        createdAt: 1,
      })
      .run();

    const retried = retryTaskWithCurrentModel(db, new TaskCenter(db), "tsk_1");

    expect(retried?.model).toBe("deepseek::deepseek-v4-flash");
  });

  it("retries only failed tasks in the project and is idempotent", () => {
    const db = makeDb();
    db.insert(tasks)
      .values([
        {
          id: "tsk_failed",
          projectId: "prj_1",
          type: "export",
          relatedObject: null,
          state: "failed",
          startTime: 1,
          endTime: 2,
          payload: {},
          createdAt: 1,
        },
        {
          id: "tsk_succeeded",
          projectId: "prj_1",
          type: "export",
          relatedObject: null,
          state: "succeeded",
          startTime: 1,
          endTime: 2,
          payload: {},
          createdAt: 1,
        },
        {
          id: "tsk_other_project",
          projectId: "prj_2",
          type: "export",
          relatedObject: null,
          state: "failed",
          startTime: 1,
          endTime: 2,
          payload: {},
          createdAt: 1,
        },
      ])
      .run();
    const center = new TaskCenter(db);
    const ids = ["tsk_failed", "tsk_succeeded", "tsk_other_project", "tsk_missing"];

    const first = retryFailedBatch(db, center, ids, "prj_1");
    expect(first.retried.map((task) => task.id)).toEqual(["tsk_failed"]);
    expect(first.skipped).toEqual([
      { id: "tsk_succeeded", reason: "not_failed_at_retry_time" },
      { id: "tsk_other_project", reason: "not_found" },
      { id: "tsk_missing", reason: "not_found" },
    ]);

    const second = retryFailedBatch(db, center, ids, "prj_1");
    expect(second.retried).toEqual([]);
    expect(second.skipped).toEqual([
      { id: "tsk_failed", reason: "not_failed_at_retry_time" },
      { id: "tsk_succeeded", reason: "not_failed_at_retry_time" },
      { id: "tsk_other_project", reason: "not_found" },
      { id: "tsk_missing", reason: "not_found" },
    ]);
  });
});
