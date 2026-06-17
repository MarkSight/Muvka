import { join } from "node:path";
import { createDb, modelBindings, providerConfigs, runMigrations } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { buildPoolPolicy } from "./schedulerPolicy";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function task(type: string): TaskRow {
  return {
    id: `tsk_${type}`,
    projectId: "prj_1",
    type,
    relatedObject: null,
    model: null,
    description: type,
    state: "pending",
    startTime: null,
    endTime: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 2,
    payload: {},
    createdAt: 1,
  } as TaskRow;
}

describe("buildPoolPolicy", () => {
  it("routes novel text generation tasks through the configured text provider pool", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "cfg_1",
        providerId: "deepseek",
        enabled: true,
        concurrency: null,
        rateLimitPerMin: null,
        inputValues: {},
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();

    const policy = buildPoolPolicy(db);

    expect(policy.poolKey?.(task("story_bible_generation"))).toBe("deepseek");
    expect(policy.poolKey?.(task("chapter_outline_generation"))).toBe("deepseek");
    expect(policy.poolKey?.(task("chapter_writing"))).toBe("deepseek");
  });
});
