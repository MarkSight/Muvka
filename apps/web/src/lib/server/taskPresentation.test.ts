import { join } from "node:path";
import {
  createDb,
  modelBindings,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { withDisplayTaskModels } from "./taskPresentation";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("withDisplayTaskModels", () => {
  it("fills a missing task model from the task type default", () => {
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
    const task = {
      id: "tsk_1",
      projectId: "prj_1",
      scopeId: null,
      type: "story_bible_generation",
      relatedObject: null,
      model: null,
      description: "Generate story bible: Cyber Duck Shop 2077",
      state: "succeeded",
      startTime: 1,
      endTime: 2,
      workerOwner: null,
      workerHeartbeatAt: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: 2,
      payload: {},
      createdAt: 1,
    } satisfies TaskRow;

    expect(withDisplayTaskModels(db, "prj_1", [task])[0]?.model).toBe("deepseek::deepseek-chat");
  });

  it("regression: displays the video default for a video-track prompt task", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Video",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pcf_vidu",
        providerId: "vidu",
        enabled: true,
        inputValues: {},
        enabledModels: [],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_video",
        projectId: null,
        kind: "video",
        slot: "default",
        providerId: "vidu",
        modelName: "ViduQ3-pro",
      })
      .run();
    const task = {
      id: "tsk_video_prompt",
      projectId: "prj_1",
      scopeId: null,
      type: "prompt_generation",
      relatedObject: { kind: "video_track", id: "trk_1" },
      model: null,
      description: "Generate video prompt",
      state: "succeeded",
      startTime: 1,
      endTime: 2,
      workerOwner: null,
      workerHeartbeatAt: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: 2,
      payload: {},
      createdAt: 1,
    } satisfies TaskRow;

    expect(withDisplayTaskModels(db, "prj_1", [task])[0]?.model).toBe("vidu::ViduQ3-pro");
  });
});
