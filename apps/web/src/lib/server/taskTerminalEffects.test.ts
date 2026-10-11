import { join } from "node:path";
import { assets, createDb, eq, projects, runMigrations, users } from "@markartland/db";
import { TaskType, now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { TASK_TERMINAL_EFFECT_POLICIES, applyTaskTerminalEffects } from "./taskTerminalEffects";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function task(overrides: Partial<TaskRow>): TaskRow {
  const timestamp = now();
  return {
    id: "tsk_terminal",
    projectId: "p1",
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: "ast_1" },
    model: null,
    description: "",
    state: "failed",
    startTime: timestamp,
    endTime: timestamp,
    failureReason: "provider rejected the request",
    retryCount: 0,
    maxRetries: 0,
    payload: {},
    createdAt: timestamp,
    ...overrides,
  } as TaskRow;
}

describe("task terminal effects owner", () => {
  it("covers every TaskType and pins every stateful outcome", () => {
    expect(Object.keys(TASK_TERMINAL_EFFECT_POLICIES).sort()).toEqual(
      TaskType.options.slice().sort(),
    );
    expect(
      Object.fromEntries(
        Object.entries(TASK_TERMINAL_EFFECT_POLICIES).filter(
          ([, policy]) => policy.failed !== "none" || policy.cancelled !== "none",
        ),
      ),
    ).toEqual({
      asset_image_generation: { failed: "asset_fail", cancelled: "asset_cancel" },
      derived_asset_generation: { failed: "derived_asset_fail", cancelled: "derived_asset_cancel" },
      storyboard_image_generation: {
        failed: "storyboard_fail",
        cancelled: "storyboard_cancel",
      },
      image_flow_generation: { failed: "image_flow_fail", cancelled: "image_flow_cancel" },
      prompt_generation: { failed: "prompt_target_fail", cancelled: "none" },
      video_prompt_generation: { failed: "track_fail", cancelled: "video_cancel" },
      video_generation: { failed: "track_fail", cancelled: "video_cancel" },
      creation_generation: { failed: "none", cancelled: "creation_cancel" },
      voice_binding: { failed: "voice_fail", cancelled: "voice_cancel" },
      tts_generation: { failed: "audio_fail", cancelled: "audio_cancel" },
      chapter_writing: { failed: "none", cancelled: "chapter_write_cancel" },
      chapter_event_extraction: { failed: "none", cancelled: "chapter_event_cancel" },
    });
  });

  it("routes one terminal event through the declared effect", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(users)
      .values({
        id: "usr_1",
        name: "User",
        passwordHash: "hash",
        locale: "en",
        createdAt: timestamp,
      })
      .run();
    db.insert(projects)
      .values({
        id: "p1",
        userId: "usr_1",
        name: "Project",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "p1",
        type: "character",
        name: "Hero",
        generationState: "queued",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    applyTaskTerminalEffects(db, task({ state: "running", failureReason: "must be ignored" }));
    applyTaskTerminalEffects(
      db,
      task({ type: "future_task_from_newer_database", failureReason: "must be ignored" }),
    );

    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generationState).toBe(
      "queued",
    );

    applyTaskTerminalEffects(db, task({}));

    const asset = db.select().from(assets).where(eq(assets.id, "ast_1")).get();
    expect(asset?.generationState).toBe("failed");
    expect(asset?.errorReason).toBe("provider rejected the request");
  });

  it("D-214: 退回 pending 续跑的 video_generation 不触发任何终态副作用（轨道、候选、预占原样保留）", () => {
    // 数据库一碰就抛：pending 行必须在读库之前就返回。
    const untouchable = new Proxy(
      {},
      {
        get() {
          throw new Error("terminal effects must not touch the database for a resumed task");
        },
      },
    ) as unknown as Parameters<typeof applyTaskTerminalEffects>[0];
    expect(() =>
      applyTaskTerminalEffects(
        untouchable,
        task({
          type: "video_generation",
          state: "pending",
          relatedObject: { kind: "video_track", id: "trk_1" },
          payload: { hostRecovery: { count: 1, reason: "restart", at: 1 } },
        }),
      ),
    ).not.toThrow();
  });
});
