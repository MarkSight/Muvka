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
  it("never gates dispatch on a health probe (禁止内部空转, 2026-06-23)", () => {
    // Regression: a flaky /system_stats ping could mark a live provider
    // "disconnected" and HOLD its pool, so submitted jobs sat in queue
    // "spinning" though the backend was fine. Dispatch must always be eligible;
    // a real connection failure surfaces from the send, not a preemptive gate.
    const db = makeDb();
    const policy = buildPoolPolicy(db);
    expect(policy.healthy?.("comfyui")).toBe(true);
    expect(policy.healthy?.("any-provider-id")).toBe(true);
  });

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

  it("keeps pure video prompt formatting out of the video provider pool", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "cfg_1",
        providerId: "comfyui",
        enabled: true,
        concurrency: null,
        rateLimitPerMin: null,
        inputValues: {},
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();

    const policy = buildPoolPolicy(db);

    expect(policy.poolKey?.(task("video_prompt_generation"))).toBeNull();
    expect(policy.poolKey?.(task("video_generation"))).toBe("comfyui");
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

  it("serializes mutations that target the same image, video, or audio output", () => {
    const db = makeDb();
    const policy = buildPoolPolicy(db);

    const mediaTask = (type: string, kind: string, id: string) =>
      ({ ...task(type), relatedObject: { kind, id } }) as TaskRow;

    expect(policy.serialKey?.(mediaTask("asset_image_generation", "asset", "ast_1"))).toBe(
      "media:image:prj_1:asset:ast_1",
    );
    expect(policy.serialKey?.(mediaTask("storyboard_image_generation", "storyboard", "sb_1"))).toBe(
      "media:image:prj_1:storyboard:sb_1",
    );
    expect(policy.serialKey?.(mediaTask("tts_generation", "storyboard", "sb_1"))).toBe(
      "media:audio:prj_1:storyboard:sb_1",
    );
    expect(policy.serialKey?.(mediaTask("video_prompt_generation", "video_track", "trk_1"))).toBe(
      "media:video:prj_1:video_track:trk_1",
    );
    expect(policy.serialKey?.(mediaTask("video_generation", "video_track", "trk_1"))).toBe(
      "media:video:prj_1:video_track:trk_1",
    );
  });
});
