import { join } from "node:path";
import {
  chapters,
  createDb,
  modelBindings,
  novels,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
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

  it("serializes chapter writing by source novel", () => {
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
    db.insert(novels)
      .values({
        id: "nvl_1",
        projectId: "prj_1",
        title: "Novel",
        author: "",
        sourcePath: null,
        mode: "authored",
        idea: "",
        styleId: "",
        setup: {},
        status: "outlined",
        createdAt: 1,
      })
      .run();
    db.insert(chapters)
      .values({
        id: "chp_1",
        novelId: "nvl_1",
        projectId: "prj_1",
        index: 0,
        title: "Chapter 1",
        content: "",
        outline: "",
        writeState: "idle",
      })
      .run();

    const policy = buildPoolPolicy(db);
    const row = {
      ...task("chapter_writing"),
      relatedObject: { kind: "chapter", id: "chp_1" },
    } as TaskRow;

    expect(policy.serialKey?.(row)).toBe("chapter_writing:nvl_1");
  });
});
