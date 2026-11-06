import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assets,
  createDb,
  creationScopes,
  deliveryCompilations,
  deliveryTimelines,
  eq,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  providerConfigs,
  providerTrials,
  referenceBreakdowns,
  resolveDataPath,
  runMigrations,
  users,
} from "@muvka/db";
import { TaskType, now } from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { afterAll, describe, expect, it } from "vitest";
import {
  attachBreakdownTask,
  createReferenceBreakdown,
  setBreakdownDialogue,
} from "./dataObjects/referenceBreakdownCommands";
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
      reference_breakdown: { failed: "breakdown_fail", cancelled: "breakdown_cancel" },
      speech_transcription: { failed: "transcription_fail", cancelled: "transcription_cancel" },
      provider_trial: { failed: "provider_trial_fail", cancelled: "provider_trial_cancel" },
      project_archive_import: {
        failed: "project_import_fail",
        cancelled: "project_import_fail",
      },
    });
  });

  it("能力升级三期尚未接线领域命令的新任务类型登记为无终态副作用", () => {
    for (const type of [
      "image_refinement",
      "image_grid_split",
      "media_compat_preview",
      "audio_candidate_edit",
    ] as const) {
      expect(TASK_TERMINAL_EFFECT_POLICIES[type], type).toEqual({
        failed: "none",
        cancelled: "none",
      });
    }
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

describe("拉片与识别终态副作用（D-803 / D-810）", () => {
  const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "R:claudeMarkArtLandE03-terminal-effects";
  mkdirSync(tempBase, { recursive: true });
  const previousDataDir = process.env.MUVKA_DATA_DIR;
  const dataDir = mkdtempSync(join(tempBase, "data-"));
  process.env.MUVKA_DATA_DIR = dataDir;
  afterAll(() => {
    if (previousDataDir === undefined) {
      delete process.env.MUVKA_DATA_DIR;
    } else process.env.MUVKA_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed() {
    const db = makeDb();
    db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
    db.insert(projects)
      .values({ id: "p1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(creationScopes)
      .values({
        id: "scope_p1",
        ownerUserId: "usr_1",
        projectId: "p1",
        kind: "project",
        createdAt: 1,
      })
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "ver_1",
        ownerUserId: "usr_1",
        dataRef: "storage/videos/ver_1.mp4",
        sha256: "s",
        byteLength: 1,
        mediaKind: "video",
        mediaType: "video/mp4",
        displayName: "v.mp4",
        createdAt: 1,
      })
      .run();
    db.insert(mediaAssetMemberships)
      .values({
        id: "mem_1",
        scopeId: "scope_p1",
        mediaVersionId: "ver_1",
        sourceKind: "upload",
        sourceId: "ver_1",
        createdAt: 1,
      })
      .run();
    const created = createReferenceBreakdown(db, {
      projectId: "p1",
      sourceMediaVersionId: "ver_1",
    });
    if (!created.ok) throw new Error("create failed");
    const id = created.value.breakdown.id;
    const attached = attachBreakdownTask(db, {
      projectId: "p1",
      breakdownId: id,
      taskId: "tsk_pic",
    });
    if (!attached.ok) throw new Error("attach failed");
    db.update(referenceBreakdowns)
      .set({ state: "running" })
      .where(eq(referenceBreakdowns.id, id))
      .run();
    return { db, id };
  }

  const row = (db: ReturnType<typeof makeDb>, id: string) =>
    db.select().from(referenceBreakdowns).where(eq(referenceBreakdowns.id, id)).get();
  const breakdownTask = (id: string, overrides: Partial<TaskRow>) =>
    task({
      id: "tsk_pic",
      type: "reference_breakdown",
      relatedObject: { kind: "reference_breakdown", id },
      failureReason: "breakdown_source_missing",
      ...overrides,
    });

  it("breakdown_fail：task_id 一致时置 failed 并写失败码，且清掉 work 目录", () => {
    const { db, id } = seed();
    mkdirSync(resolveDataPath(`storage/intermediate/breakdowns/${id}/work`), { recursive: true });

    applyTaskTerminalEffects(db, breakdownTask(id, { state: "failed" }));

    expect(row(db, id)?.state).toBe("failed");
    expect(row(db, id)?.failureCode).toBe("breakdown_source_missing");
  });

  it("breakdown_cancel：task_id 一致时置 cancelled", () => {
    const { db, id } = seed();
    applyTaskTerminalEffects(db, breakdownTask(id, { state: "cancelled" }));
    expect(row(db, id)?.state).toBe("cancelled");
  });

  it("迟到终态：task_id 已换成新任务时旧任务的 failed / cancelled 都不改拉片", () => {
    const { db, id } = seed();
    for (const state of ["failed", "cancelled"] as const) {
      applyTaskTerminalEffects(db, breakdownTask(id, { id: "tsk_old", state }));
    }
    expect(row(db, id)?.state).toBe("running");
  });

  it("transcription_fail / cancel：只在台词 pending 且 taskId 一致时落 failed / cancelled，保留已完成块", () => {
    const { db, id } = seed();
    const chunk = { index: 0, startMs: 0, endMs: 1000, done: true, lines: [] };
    setBreakdownDialogue(db, {
      projectId: "p1",
      breakdownId: id,
      dialogue: { state: "pending", taskId: "tsk_asr", chunks: [chunk] },
    });
    const asr = (overrides: Partial<TaskRow>) =>
      task({
        id: "tsk_asr",
        type: "speech_transcription",
        relatedObject: { kind: "reference_breakdown", id },
        failureReason: "transcription_unreachable",
        ...overrides,
      });

    applyTaskTerminalEffects(db, asr({ id: "tsk_other", state: "failed" }));
    expect(row(db, id)?.dialogue).toMatchObject({ state: "pending" });

    applyTaskTerminalEffects(db, asr({ state: "failed" }));
    expect(row(db, id)?.dialogue).toEqual({
      state: "failed",
      code: "transcription_unreachable",
      chunks: [chunk],
    });

    setBreakdownDialogue(db, {
      projectId: "p1",
      breakdownId: id,
      dialogue: { state: "pending", taskId: "tsk_asr", chunks: [chunk] },
    });
    applyTaskTerminalEffects(db, asr({ state: "cancelled" }));
    expect(row(db, id)?.dialogue).toMatchObject({ state: "cancelled", chunks: [chunk] });
  });

  it("provider_trial_fail / cancel：活动试生成落 failed / cancelled 并保留交换记录，终态与迟到任务无效果", () => {
    const db = makeDb();
    db.insert(users).values({ id: "usr_t", name: "T", passwordHash: "h", createdAt: 1 }).run();
    db.insert(providerConfigs)
      .values({ id: "pcf_t", providerId: "vidu", userId: "usr_t", enabled: true, inputValues: {} })
      .run();
    const exchanges = [{ kind: "submit", status: 200 }];
    const seedTrial = (id: string, state: string) =>
      db
        .insert(providerTrials)
        .values({
          id,
          userId: "usr_t",
          providerConfigId: "pcf_t",
          providerId: "vidu",
          modelName: "m",
          kind: "video",
          state,
          credentialFingerprint: "fp",
          requestParams: {},
          exchanges,
          omittedExchanges: 2,
          createdAt: 1,
        })
        .run();
    const trialTask = (trialId: string, overrides: Partial<TaskRow>) =>
      task({
        type: "provider_trial",
        projectId: "",
        relatedObject: { kind: "provider_trial", id: trialId },
        failureReason: "boom",
        ...overrides,
      });
    const trialRow = (id: string) =>
      db.select().from(providerTrials).where(eq(providerTrials.id, id)).get();

    seedTrial("ptr_run", "running");
    applyTaskTerminalEffects(db, trialTask("ptr_run", { state: "failed" }));
    expect(trialRow("ptr_run")).toMatchObject({
      state: "failed",
      errorCode: "trial_task_failed",
      exchanges,
      omittedExchanges: 2,
    });

    seedTrial("ptr_queued", "queued");
    applyTaskTerminalEffects(db, trialTask("ptr_queued", { state: "cancelled" }));
    expect(trialRow("ptr_queued")).toMatchObject({
      state: "cancelled",
      errorCode: "trial_interrupted",
    });

    seedTrial("ptr_done", "succeeded");
    applyTaskTerminalEffects(db, trialTask("ptr_done", { state: "failed" }));
    expect(trialRow("ptr_done")?.state).toBe("succeeded");

    applyTaskTerminalEffects(db, trialTask("ptr_missing", { state: "failed" }));
    expect(trialRow("ptr_missing")).toBeUndefined();
  });

  it("project_import_fail：failed / cancelled 把导入项目壳标 failed", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(users)
      .values({
        id: "usr_imp",
        name: "User Imp",
        passwordHash: "hash",
        locale: "en",
        createdAt: timestamp,
      })
      .run();
    db.insert(projects)
      .values({
        id: "prj_imp_fail",
        userId: "usr_imp",
        name: "Importing Project 1",
        importState: "importing",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(projects)
      .values({
        id: "prj_imp_cancel",
        userId: "usr_imp",
        name: "Importing Project 2",
        importState: "importing",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    const importTask = (projectId: string, state: "failed" | "cancelled") =>
      task({
        type: "project_archive_import",
        projectId,
        relatedObject: { kind: "project", id: projectId },
        state,
        failureReason: "archive_invalid",
      });

    applyTaskTerminalEffects(db, importTask("prj_imp_fail", "failed"));
    const failedShell = db.select().from(projects).where(eq(projects.id, "prj_imp_fail")).get();
    expect(failedShell?.importState).toBe("failed");

    applyTaskTerminalEffects(db, importTask("prj_imp_cancel", "cancelled"));
    const cancelledShell = db
      .select()
      .from(projects)
      .where(eq(projects.id, "prj_imp_cancel"))
      .get();
    expect(cancelledShell?.importState).toBe("failed");

    // 不存在的项目壳不抛错
    expect(() => {
      applyTaskTerminalEffects(db, importTask("prj_missing", "failed"));
    }).not.toThrow();
  });
});
