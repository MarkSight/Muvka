/**
 * `promoBatchView` 的用例：批次视图与循环对账报告。
 *
 * 两个批次口径贯穿全文：老批次 `params` 只有 `count`，对账按 `stage` 逐环节判定；新批次
 * `params` 带 `productionRunId` 与 `pipelineVersion: "2.0"`，走 production run 与证据判定
 * （`checks[].evidenceFrames`）。夹具只预置批次行，任务行按用例用 `addReconciliationTask` 追加。
 */

import { fileURLToPath } from "node:url";
import {
  createDb,
  eq,
  promoBatchRuns,
  runMigrations,
  scriptEpisodes,
  tasks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import { loopReconciliation, readPromoBatchView } from "./promoBatchView";

const BATCH_ID = "batch_1";
const PROJECT_ID = "project_1";
const STAGES = [
  "script",
  "shooting_plan",
  "storyboard",
  "keyframe",
  "track_prompt",
  "video",
] as const;

type Stage = (typeof STAGES)[number];

function makeDb(params: Record<string, unknown> = {}) {
  const db = createDb(":memory:");
  runMigrations(db, fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url)));
  db.insert(promoBatchRuns)
    .values({
      id: BATCH_ID,
      projectId: PROJECT_ID,
      name: "First batch",
      params,
      state: "pending",
      stopRequested: false,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function addReconciliationTask(
  db: ReturnType<typeof makeDb>,
  input: {
    clipId: string;
    stage: string;
    state: string;
    createdAt: number;
    failureReason?: string | null;
    payload?: Record<string, unknown>;
  },
) {
  db.insert(tasks)
    .values({
      id: `reconcile-${input.clipId}-${input.stage}`,
      projectId: PROJECT_ID,
      type: input.stage === "ai_video" ? "video_generation" : "creative_document_generation",
      relatedObject: null,
      model: null,
      description: `${input.clipId} ${input.stage}`,
      state: input.state,
      startTime: null,
      endTime: null,
      failureReason: input.failureReason ?? null,
      retryCount: 0,
      maxRetries: 2,
      payload: {
        batchId: BATCH_ID,
        clipId: input.clipId,
        stage: input.stage,
        ...(input.payload ?? {}),
      },
      createdAt: input.createdAt,
    })
    .run();
}

function addEpisode(
  db: ReturnType<typeof makeDb>,
  clipId: string,
  episodeId = `${clipId}_episode`,
  legacyBatchId: string | null = null,
) {
  db.insert(scriptEpisodes)
    .values({
      id: episodeId,
      projectId: PROJECT_ID,
      episode: Number(clipId.replace("clip_", "")),
      name: clipId,
      content: "",
      structured: {
        clipBrief: { id: clipId, ...(legacyBatchId ? { batchId: legacyBatchId } : {}) },
      },
      extractState: "idle",
      errorReason: null,
      version: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return episodeId;
}

function addTask(
  db: ReturnType<typeof makeDb>,
  clipId: string,
  stage: Stage,
  state: string,
  episodeId: string,
  includeBatchId = true,
) {
  db.insert(tasks)
    .values({
      id: `${clipId}-${stage}`,
      projectId: PROJECT_ID,
      type: stage === "video" ? "video_generation" : "creative_document_generation",
      relatedObject: null,
      model: null,
      description: `${clipId} ${stage}`,
      state,
      startTime: null,
      endTime: null,
      failureReason: state === "failed" ? "provider_unavailable" : null,
      retryCount: state === "failed" ? 1 : 0,
      maxRetries: 2,
      payload: {
        ...(includeBatchId ? { batchId: BATCH_ID } : {}),
        clipId,
        scriptEpisodeId: episodeId,
        stage,
      },
      createdAt: 2,
    })
    .run();
}

function seedThreeClips() {
  const db = makeDb();
  const episodeIds = new Map(
    ["clip_1", "clip_2"].map((clipId) => [clipId, addEpisode(db, clipId)]),
  );
  episodeIds.set("clip_3", addEpisode(db, "clip_3", "clip_3_episode", BATCH_ID));
  const states: Record<string, readonly string[]> = {
    clip_1: ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded"],
    clip_2: ["running", "pending", "succeeded", "failed", "cancelled", "succeeded"],
    clip_3: ["pending", "pending", "pending", "pending", "pending", "pending"],
  };

  for (const clipId of ["clip_1", "clip_2", "clip_3"]) {
    for (const [index, stage] of STAGES.entries()) {
      addTask(
        db,
        clipId,
        stage,
        states[clipId]?.[index] ?? "pending",
        episodeIds.get(clipId)!,
        clipId !== "clip_3",
      );
    }
  }
  return db;
}

describe("E-05 production run id display", () => {
  it("returns null productionRunId for legacy batch", () => {
    const db = makeDb({ count: 1 });
    const view = readPromoBatchView(db, PROJECT_ID, BATCH_ID);
    expect(view?.productionRunId).toBeNull();
  });

  it("returns the productionRunId for new-style batch", () => {
    const db = makeDb({ count: 1, productionRunId: "run_view_1", pipelineVersion: "2.0" });
    const view = readPromoBatchView(db, PROJECT_ID, BATCH_ID);
    expect(view?.productionRunId).toBe("run_view_1");
  });

  it("shows evidence status for new-style batch in loop reconciliation", () => {
    const db = makeDb({ count: 2, productionRunId: "run_2", pipelineVersion: "2.0" });
    // 一条 delivery_gate_check 任务带 uncertain 判定（E-05 的 payload 形状），
    // 另一条全 pass；下面断言两条的 evidenceStatus 必须分别映射成 uncertain 与 pass
    addReconciliationTask(db, {
      clipId: "clip_0",
      stage: "delivery_gate",
      state: "succeeded",
      createdAt: 1,
      payload: {
        pipeline: "game_promo_clip",
        phase: "phase2",
        checks: [
          { id: "anatomy", status: "uncertain", evidenceFrames: [] },
          { id: "temporal_consistency", status: "uncertain", evidenceFrames: [] },
        ],
      },
    });
    addReconciliationTask(db, {
      clipId: "clip_1",
      stage: "delivery_gate",
      state: "succeeded",
      createdAt: 1,
      payload: {
        pipeline: "game_promo_clip",
        phase: "phase2",
        checks: [
          { id: "anatomy", status: "pass", evidenceFrames: [] },
          { id: "temporal_consistency", status: "pass", evidenceFrames: [] },
        ],
      },
    });

    const report = loopReconciliation(db, PROJECT_ID, BATCH_ID);

    expect(report).not.toBeNull();
    expect(report?.items[0]?.evidenceStatus).toBe("uncertain");
    expect(report?.items[1]?.evidenceStatus).toBe("pass");
  });

  it("shows null evidence status for legacy batch in loop reconciliation", () => {
    const db = makeDb({ count: 1 });
    addReconciliationTask(db, {
      clipId: "clip_0",
      stage: "delivery_gate",
      state: "succeeded",
      createdAt: 1,
      payload: { gate: "pass" },
    });

    const report = loopReconciliation(db, PROJECT_ID, BATCH_ID);

    expect(report).not.toBeNull();
    expect(report?.items[0]?.evidenceStatus).toBeNull();
  });

  it("shows pending evidence status when no delivery gate task exists for new batch", () => {
    const db = makeDb({ count: 1, productionRunId: "run_3", pipelineVersion: "2.0" });
    addReconciliationTask(db, {
      clipId: "clip_0",
      stage: "composite",
      state: "succeeded",
      createdAt: 1,
    });

    const report = loopReconciliation(db, PROJECT_ID, BATCH_ID);

    expect(report).not.toBeNull();
    expect(report?.items[0]?.evidenceStatus).toBe("pending");
  });
});

describe("批次聚合视图", () => {
  it("从任务行与旧 episode 成员标记聚合 3 个片段的 6 个阶段", () => {
    const view = readPromoBatchView(seedThreeClips(), PROJECT_ID, BATCH_ID);

    expect(view).not.toBeNull();
    expect(view?.clips).toHaveLength(3);
    expect(view?.clips.flatMap((clip) => Object.keys(clip.stages))).toHaveLength(18);
    expect(view?.clips.map((clip) => clip.clipId)).toEqual(["clip_1", "clip_2", "clip_3"]);
    expect(
      view?.clips.every((clip) => Object.keys(clip.stages).join(",") === STAGES.join(",")),
    ).toBe(true);
    expect(view?.clips.find((clip) => clip.clipId === "clip_1")?.stages.video).toMatchObject({
      state: "succeeded",
      taskId: "clip_1-video",
    });
    expect(view?.clips.find((clip) => clip.clipId === "clip_2")?.stages.keyframe).toMatchObject({
      state: "failed",
      failureReason: "provider_unavailable",
      retryCount: 1,
    });
    expect(view?.clips.find((clip) => clip.clipId === "clip_3")?.stages.video).toMatchObject({
      state: "pending",
      taskId: "clip_3-video",
    });
  });

  it("删除派生任务行后立即回退到 pending", () => {
    const db = seedThreeClips();

    expect(
      readPromoBatchView(db, PROJECT_ID, BATCH_ID)?.clips.find((clip) => clip.clipId === "clip_3")
        ?.stages.video,
    ).toMatchObject({ state: "pending", taskId: "clip_3-video" });

    db.delete(tasks).where(eq(tasks.id, "clip_3-video")).run();

    expect(
      readPromoBatchView(db, PROJECT_ID, BATCH_ID)?.clips.find((clip) => clip.clipId === "clip_3")
        ?.stages.video,
    ).toEqual({
      state: "pending",
      taskId: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: 0,
      createdAt: null,
    });
  });

  it("为 50 条循环生成只读对账单并保持 N=M+K+仍在跑", () => {
    const db = makeDb({ count: 50, variantAxis: "hook", casting: { seed: "reconcile-seed" } });
    const tags = (index: number) => ({
      hookType: index % 2 === 0 ? "movement" : "reveal",
      narrativeStyleId: "promo-narrative-cinematic-teaser",
      gameplayProofKind: index % 4 === 0 ? "synth" : "clip",
      gameplayProofProvenance: index % 4 === 0 ? "synthesized" : "imported",
      castRoles: [`hero-${index % 5}`],
      seed: `clip-seed-${index}`,
    });

    for (let index = 0; index < 34; index += 1) {
      addReconciliationTask(db, {
        clipId: `clip_${index}`,
        stage: "composite",
        state: "succeeded",
        createdAt: index + 1,
        payload: {
          tags: tags(index),
          ...(index < 10 ? { featureCardConfidence: "low" } : {}),
        },
      });
      if (index < 28) {
        addReconciliationTask(db, {
          clipId: `clip_${index}`,
          stage: "delivery_gate",
          state: "succeeded",
          createdAt: index + 100,
          payload: { gate: "pass" },
        });
      }
    }

    const blockedReasons = ["model_not_configured", "missing_input", "ffmpeg_not_found"];
    for (let index = 34; index < 43; index += 1) {
      const reason = blockedReasons[(index - 34) % blockedReasons.length]!;
      addReconciliationTask(db, {
        clipId: `clip_${index}`,
        stage: "ai_video",
        state: "failed",
        createdAt: index + 1,
        failureReason: reason,
        payload: { tags: tags(index) },
      });
    }

    for (let index = 43; index < 50; index += 1) {
      addReconciliationTask(db, {
        clipId: `clip_${index}`,
        stage: "ai_video",
        state: index % 2 === 0 ? "running" : "pending",
        createdAt: index + 1,
        payload: { tags: tags(index) },
      });
    }

    const report = loopReconciliation(db, PROJECT_ID, BATCH_ID);

    expect(report).not.toBeNull();
    if (!report) throw new Error("reconciliation report missing");
    expect(report.planned).toBe(50);
    expect(report.succeeded).toBe(34);
    expect(report.blocked).toEqual({
      total: 9,
      byReason: { ffmpeg_not_found: 3, missing_input: 3, model_not_configured: 3 },
    });
    expect(report.running).toBe(7);
    expect(report.passedGate).toBe(28);
    expect(report.lowConfidenceFeatureCards).toBe(10);
    expect(report.syntheticGameplayProofRatio).toBe(0.26);
    expect(report.variantAxis).toBe("hook");
    expect(report.seed).toBe("reconcile-seed");
    expect(report.items).toHaveLength(50);
    expect(report.items[0]).toMatchObject({
      clipId: "clip_0",
      state: "succeeded",
      tagVector: tags(0),
    });
    expect(report.items[34]).toMatchObject({
      clipId: "clip_34",
      state: "blocked",
      blockedReason: "model_not_configured",
    });
    expect(report.planned).toBe(report.succeeded + report.blocked.total + report.running);
  });

  it("由服务端 owner 计算两相进度并锁住相 2 barrier", () => {
    const db = makeDb({ count: 1 });
    addReconciliationTask(db, {
      clipId: "clip_phase",
      stage: "feature_card",
      state: "succeeded",
      createdAt: 1,
      payload: { pipeline: "game_promo_clip", phase: "phase1" },
    });
    addReconciliationTask(db, {
      clipId: "clip_phase",
      stage: "prompt",
      state: "running",
      createdAt: 2,
      payload: { pipeline: "game_promo_clip", phase: "phase1" },
    });
    addReconciliationTask(db, {
      clipId: "clip_phase",
      stage: "ai_video",
      state: "running",
      createdAt: 3,
      payload: { pipeline: "game_promo_clip", phase: "phase2" },
    });

    const report = loopReconciliation(db, PROJECT_ID, BATCH_ID);

    expect(report?.phaseProgress).toMatchObject({
      phase1: {
        completed: 1,
        total: 5,
        stages: ["read_image", "feature_card", "recipe", "script", "prompt"],
      },
      phase2: {
        state: "waiting",
        total: 5,
        stages: ["first_frame", "ai_video", "composite", "overlay", "delivery_gate"],
      },
      barrier: "locked",
    });
  });
});
