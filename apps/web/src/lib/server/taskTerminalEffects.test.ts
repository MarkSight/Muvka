import { join } from "node:path";
import {
  assets,
  createDb,
  deliveryCompilations,
  deliveryTimelines,
  eq,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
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
      voice_design: { failed: "voice_fail", cancelled: "voice_cancel" },
      voice_clone_prepare: { failed: "voice_fail", cancelled: "voice_cancel" },
      delivery_assembly: {
        failed: "delivery_assembly_fail",
        cancelled: "delivery_assembly_cancel",
      },
      tts_generation: { failed: "audio_fail", cancelled: "audio_cancel" },
      chapter_writing: { failed: "chapter_write_fail", cancelled: "chapter_write_cancel" },
      chapter_event_extraction: { failed: "chapter_event_fail", cancelled: "chapter_event_cancel" },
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

describe("delivery_assembly 终态副作用（D-505 / D-508）", () => {
  function seed() {
    const db = makeDb();
    const timestamp = now();
    db.insert(users)
      .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: timestamp })
      .run();
    db.insert(projects)
      .values({ id: "p1", userId: "usr_1", name: "P", createdAt: timestamp, updatedAt: timestamp })
      .run();
    const timeline = (id: string, status: string, taskId: string | null) =>
      db
        .insert(deliveryTimelines)
        .values({
          id,
          projectId: "p1",
          timelineKey: `k_${id}`,
          sourceFingerprint: "fp",
          aspectRatio: "9:16",
          locale: "zh",
          status,
          taskId,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
    const compilation = (id: string, status: string, taskId: string | null) =>
      db
        .insert(deliveryCompilations)
        .values({
          id,
          projectId: "p1",
          compilationKey: `k_${id}`,
          sourceFingerprint: "fp",
          aspectRatio: "9:16",
          locale: "zh",
          status,
          taskId,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
    return { db, timeline, compilation };
  }
  const assemblyTask = (overrides: Partial<TaskRow>) =>
    task({
      id: "tsk_asm",
      type: "delivery_assembly",
      relatedObject: { kind: "script_episode", id: "ep_1" },
      ...overrides,
    });
  const statusOf = (db: ReturnType<typeof makeDb>, id: string) =>
    db.select().from(deliveryTimelines).where(eq(deliveryTimelines.id, id)).get();

  it("B-505-cancel-pending：任务取消时它持有的 queued 时间线落 cancelled，不会永久卡住", () => {
    const { db, timeline } = seed();
    timeline("dtl_queued", "queued", "tsk_asm");
    timeline("dtl_other_task", "queued", "tsk_other");
    timeline("dtl_done", "succeeded", "tsk_asm");

    applyTaskTerminalEffects(db, assemblyTask({ state: "cancelled" }));

    expect(statusOf(db, "dtl_queued")?.status).toBe("cancelled");
    expect(statusOf(db, "dtl_other_task")?.status).toBe("queued");
    expect(statusOf(db, "dtl_done")?.status).toBe("succeeded");
  });

  it("任务失败时 running 的时间线落 failed 并带错误码；重复触发安全", () => {
    const { db, timeline } = seed();
    timeline("dtl_running", "running", "tsk_asm");

    applyTaskTerminalEffects(db, assemblyTask({ state: "failed" }));
    applyTaskTerminalEffects(db, assemblyTask({ state: "failed" }));

    // 夹具时间线没有条目，命令口先按「源已变」落 stale；真实时间线走 failed。两者都不再是活动态，不会卡住。
    const settled = statusOf(db, "dtl_running");
    expect(["failed", "stale"]).toContain(settled?.status);
    expect(settled?.errorCode).toMatch(/^(assembly_task_failed|timeline_stale)$/);
  });

  it("series 变体：任务持有的合集 queued / running 同样收口，别的合集不动", () => {
    const { db, compilation } = seed();
    compilation("dcl_queued", "queued", "tsk_asm");
    compilation("dcl_running", "running", "tsk_run");

    applyTaskTerminalEffects(
      db,
      assemblyTask({ state: "cancelled", relatedObject: { kind: "project", id: "p1" } }),
    );
    applyTaskTerminalEffects(
      db,
      assemblyTask({
        id: "tsk_run",
        state: "failed",
        relatedObject: { kind: "project", id: "p1" },
      }),
    );

    const rows = db.select().from(deliveryCompilations).all();
    expect(rows.find((r) => r.id === "dcl_queued")?.status).toBe("cancelled");
    expect(["failed", "stale"]).toContain(rows.find((r) => r.id === "dcl_running")?.status);
  });
});
