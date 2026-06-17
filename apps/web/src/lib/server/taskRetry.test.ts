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
import { retryTaskWithCurrentModel } from "./taskRetry";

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
        failureReason: "No enabled text model",
        retryCount: 0,
        maxRetries: 2,
        payload: {},
        createdAt: 1,
      })
      .run();

    const retried = retryTaskWithCurrentModel(db, new TaskCenter(db), "tsk_1");

    expect(retried?.state).toBe("pending");
    expect(retried?.model).toBe("deepseek::deepseek-v4-flash");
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
        defaultTextModel: "deepseek::deepseek-v4-flash",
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
});
