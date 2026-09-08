import { join } from "node:path";
import {
  createDb,
  creativeMemory,
  projects,
  promoBatchRuns,
  runMigrations,
  scriptEpisodes,
  tasks,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { auditOwner } from "../audit/auditOwner";
import type { OperationContext } from "./contracts";
import {
  createPromoBatchRun,
  finalizePromoBatchRun,
  isLegacyBatch,
  isProductionRunBatch,
  recordOutcome,
  requestPromoBatchStop,
  resumeBatch,
  stopBatch,
} from "./promoBatchCommands";
import type { PromoOutcomeInput } from "./promoBatchCommands";

function creativeTags(hookType: string, castRole: string) {
  return {
    purpose: "ua_creative" as const,
    hookType,
    hookVariantId: `${hookType}-variant`,
    narrativeStyleId: "cinematic-teaser",
    sceneStyleId: "battlefield",
    castRoles: [castRole],
    durationTier: "15s",
    aspect: "9:16" as const,
    gameplayProofKind: "clip" as const,
    gameplayProofProvenance: "imported" as const,
    ctaVariant: "play-now",
    audioTone: "urgent",
    engine: "ltx",
    seed: `seed-${hookType}`,
  };
}

function outcome(
  index: number,
  hookType: string,
  castRole: string,
  metrics: PromoOutcomeInput["metrics"],
): PromoOutcomeInput {
  return {
    batchId: "batch_1",
    creativeId: `creative_${index}`,
    tags: creativeTags(hookType, castRole),
    metrics,
  };
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "u", name: "User", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "p",
      userId: "u",
      name: "Promo",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

type PromoTaskStage =
  | "script"
  | "shooting_plan"
  | "storyboard"
  | "keyframe"
  | "track_prompt"
  | "video";
type PromoTaskState = "pending" | "running" | "succeeded" | "cancelled";

type PromoTwoPhase = "phase1" | "phase2";
type PromoTwoPhaseStage =
  | "read_image"
  | "feature_card"
  | "recipe"
  | "script"
  | "prompt"
  | "first_frame"
  | "ai_video"
  | "composite"
  | "overlay"
  | "delivery_gate";

function addPromoTask(
  db: ReturnType<typeof makeDb>,
  input: {
    id: string;
    clipId: string;
    stage: PromoTaskStage;
    state: PromoTaskState;
    createdAt: number;
  },
) {
  db.insert(tasks)
    .values({
      id: input.id,
      projectId: "p",
      type: input.stage === "video" ? "video_generation" : "creative_document_generation",
      relatedObject: { kind: "promo_clip_target", id: `${input.clipId}:${input.stage}` },
      model: null,
      description: `${input.clipId} ${input.stage}`,
      state: input.state,
      startTime: null,
      endTime: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: 2,
      payload: {
        pipeline: "game_promo_clip",
        batchId: "batch_1",
        clipId: input.clipId,
        stage: input.stage,
        target: input.stage === "video" ? "video_track" : "episode_workspace",
      },
      createdAt: input.createdAt,
    })
    .run();
}

function addTwoPhasePromoTask(
  db: ReturnType<typeof makeDb>,
  input: {
    id: string;
    clipId: string;
    phase: PromoTwoPhase;
    stage: PromoTwoPhaseStage;
    state: PromoTaskState;
    createdAt: number;
  },
) {
  const type =
    input.stage === "read_image"
      ? "asset_extraction"
      : input.stage === "feature_card"
        ? "asset_feature_extraction"
        : input.stage === "recipe" || input.stage === "script"
          ? "creative_document_generation"
          : input.stage === "prompt"
            ? "prompt_generation"
            : input.stage === "first_frame"
              ? "storyboard_image_generation"
              : input.stage === "ai_video"
                ? "video_generation"
                : input.stage === "delivery_gate"
                  ? "delivery_gate_check"
                  : "video_composite";
  db.insert(tasks)
    .values({
      id: input.id,
      projectId: "p",
      type,
      relatedObject: {
        kind: "promo_clip_target",
        id: `${input.clipId}:${input.phase}:${input.stage}`,
      },
      model: null,
      description: `${input.clipId} ${input.phase} ${input.stage}`,
      state: input.state,
      startTime: null,
      endTime: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: 2,
      payload: {
        pipeline: "game_promo_clip",
        batchId: "batch_1",
        clipId: input.clipId,
        phase: input.phase,
        stage: input.stage,
        target: input.stage,
      },
      createdAt: input.createdAt,
    })
    .run();
}

const context: OperationContext = {
  projectId: "p",
  actor: "user",
  source: "api",
  operationId: "op-promo-batch",
};

describe("promo batch commands", () => {
  it("fails start and resume closed while retaining per-episode admission evidence", () => {
    const db = makeDb();

    const deniedStart = createPromoBatchRun(db, context, {
      id: "batch_missing",
      params: { episodeIds: ["episode_missing", "episode_other"] },
    });
    expect(deniedStart).toMatchObject({
      ok: false,
      code: "operation_failed",
      message: "continuity_unavailable",
      details: {
        admissions: [
          { episodeId: "episode_missing", ready: false, code: "continuity_unavailable" },
          { episodeId: "episode_other", ready: false, code: "continuity_unavailable" },
        ],
      },
    });
    expect(db.select().from(promoBatchRuns).all()).toEqual([]);

    db.insert(scriptEpisodes)
      .values({
        id: "episode_ready",
        projectId: "p",
        episode: 1,
        continuityEnforcement: "off",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      createPromoBatchRun(db, context, {
        id: "batch_resume",
        params: { episodeIds: ["episode_ready"] },
      }),
    ).toMatchObject({ ok: true });
    stopBatch(db, context, "batch_resume");
    db.delete(scriptEpisodes).run();

    const deniedResume = resumeBatch(db, context, "batch_resume");
    expect(deniedResume).toMatchObject({
      ok: false,
      message: "continuity_unavailable",
      details: { admissions: [{ episodeId: "episode_ready", ready: false }] },
    });
    expect(
      db
        .select()
        .from(promoBatchRuns)
        .all()
        .find((batch) => batch.id === "batch_resume"),
    ).toMatchObject({ state: "stopping", stopRequested: true });
  });

  it("creates an immutable params snapshot and emits an audit event", () => {
    const db = makeDb();
    const trace = auditOwner.openTrace({ kind: "task", projectId: "p" });
    const params = { aspects: ["16:9", "9:16"], maxRetries: 2, concurrency: 1 };
    let result: ReturnType<typeof createPromoBatchRun> | undefined;
    auditOwner.runInTrace(trace, () => {
      result = createPromoBatchRun(db, context, { id: "batch_1", name: "First loop", params });
    });
    params.maxRetries = 99;
    auditOwner.flush();
    auditOwner.closeTrace(trace, { status: "completed" });

    expect(result).toMatchObject({ ok: true, value: { id: "batch_1", state: "pending" } });
    expect(db.select().from(promoBatchRuns).get()?.params).toEqual({
      aspects: ["16:9", "9:16"],
      maxRetries: 2,
      concurrency: 1,
    });
    expect(auditOwner.getEvents(trace.id).some((event) => event.category === "state_write")).toBe(
      true,
    );
  });

  it("requests stop idempotently without changing the frozen params", () => {
    const db = makeDb();
    createPromoBatchRun(db, context, { id: "batch_1", params: { count: 50 } });

    const first = requestPromoBatchStop(db, context, "batch_1");
    const second = requestPromoBatchStop(
      db,
      { ...context, operationId: "op-stop-again" },
      "batch_1",
    );

    expect(first).toMatchObject({ ok: true, value: { state: "stopping", stopRequested: true } });
    expect(second).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(promoBatchRuns).get()?.params).toEqual({ count: 50 });
  });

  it("covers B6 stop branches and resumes each clip at its current stage", () => {
    const db = makeDb();
    createPromoBatchRun(db, context, { id: "batch_1", params: { count: 3 } });
    addPromoTask(db, {
      id: "clip-running-script",
      clipId: "clip-running",
      stage: "script",
      state: "succeeded",
      createdAt: 1,
    });
    addPromoTask(db, {
      id: "clip-running-video",
      clipId: "clip-running",
      stage: "video",
      state: "running",
      createdAt: 2,
    });
    for (const [index, stage] of [
      "shooting_plan",
      "storyboard",
      "keyframe",
      "track_prompt",
    ].entries()) {
      addPromoTask(db, {
        id: `clip-running-${stage}`,
        clipId: "clip-running",
        stage: stage as PromoTaskStage,
        state: "succeeded",
        createdAt: index + 20,
      });
    }
    addPromoTask(db, {
      id: "clip-pending-script",
      clipId: "clip-pending",
      stage: "script",
      state: "succeeded",
      createdAt: 3,
    });
    addPromoTask(db, {
      id: "clip-pending-shooting-plan",
      clipId: "clip-pending",
      stage: "shooting_plan",
      state: "pending",
      createdAt: 4,
    });
    addPromoTask(db, {
      id: "clip-done-script",
      clipId: "clip-done",
      stage: "script",
      state: "succeeded",
      createdAt: 5,
    });
    addPromoTask(db, {
      id: "clip-done-video",
      clipId: "clip-done",
      stage: "video",
      state: "succeeded",
      createdAt: 6,
    });

    const taskCenter = new TaskCenter(db);
    const cancel = vi.spyOn(taskCenter, "cancel");
    const firstStop = stopBatch(db, context, "batch_1", taskCenter);

    expect(firstStop).toMatchObject({
      ok: true,
      value: { state: "stopping", stopRequested: true },
    });
    expect(cancel.mock.calls.map(([taskId]) => taskId)).toEqual([
      "clip-running-video",
      "clip-pending-shooting-plan",
    ]);
    expect(taskCenter.get("clip-running-video")?.state).toBe("cancelled");
    expect(taskCenter.get("clip-pending-shooting-plan")?.state).toBe("cancelled");
    expect(taskCenter.get("clip-done-video")).toMatchObject({
      id: "clip-done-video",
      state: "succeeded",
    });

    const repeatedStop = stopBatch(
      db,
      { ...context, operationId: "op-stop-repeat" },
      "batch_1",
      taskCenter,
    );
    expect(repeatedStop).toMatchObject({ ok: true, reused: true });
    expect(cancel).toHaveBeenCalledTimes(2);

    const succeededScriptCountBeforeResume = taskCenter
      .list("p")
      .filter(
        (task) =>
          task.payload?.batchId === "batch_1" &&
          task.payload?.stage === "script" &&
          task.state === "succeeded",
      ).length;
    const succeededVideoCountBeforeResume = taskCenter
      .list("p")
      .filter(
        (task) =>
          task.payload?.batchId === "batch_1" &&
          task.payload?.stage === "video" &&
          task.state === "succeeded",
      ).length;
    const taskCountBeforeResume = taskCenter.list("p").length;

    const firstResume = resumeBatch(
      db,
      { ...context, operationId: "op-resume" },
      "batch_1",
      taskCenter,
    );
    expect(firstResume).toMatchObject({
      ok: true,
      value: { state: "pending", stopRequested: false },
    });
    expect(taskCenter.list("p").length).toBe(taskCountBeforeResume + 2);
    expect(
      taskCenter
        .list("p", ["pending"])
        .filter((task) => task.payload?.batchId === "batch_1")
        .map((task) => task.payload?.stage)
        .sort(),
    ).toEqual(["shooting_plan", "video"]);
    expect(
      taskCenter
        .list("p")
        .filter(
          (task) =>
            task.payload?.batchId === "batch_1" &&
            task.payload?.stage === "script" &&
            task.state === "succeeded",
        ),
    ).toHaveLength(succeededScriptCountBeforeResume);
    expect(
      taskCenter
        .list("p")
        .filter(
          (task) =>
            task.payload?.batchId === "batch_1" &&
            task.payload?.stage === "video" &&
            task.state === "succeeded",
        ),
    ).toHaveLength(succeededVideoCountBeforeResume);
    expect(taskCenter.get("clip-done-video")?.state).toBe("succeeded");

    const repeatedResume = resumeBatch(
      db,
      { ...context, operationId: "op-resume-repeat" },
      "batch_1",
      taskCenter,
    );
    expect(repeatedResume).toMatchObject({ ok: true, reused: true });
    expect(taskCenter.list("p").length).toBe(taskCountBeforeResume + 2);
  });

  it("writes a terminal state once and rejects a conflicting terminal transition", () => {
    const db = makeDb();
    createPromoBatchRun(db, context, { id: "batch_1", params: {} });

    const completed = finalizePromoBatchRun(db, context, "batch_1", "completed_with_failures");
    const repeated = finalizePromoBatchRun(
      db,
      { ...context, operationId: "op-repeat" },
      "batch_1",
      "completed_with_failures",
    );
    const conflicting = finalizePromoBatchRun(
      db,
      { ...context, operationId: "op-conflict" },
      "batch_1",
      "completed",
    );

    expect(completed).toMatchObject({ ok: true, value: { state: "completed_with_failures" } });
    expect(repeated).toMatchObject({ ok: true, reused: true });
    expect(conflicting).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("resumes each phase at its first unfinished stage without repeating completed work", () => {
    const db = makeDb();
    createPromoBatchRun(db, context, { id: "batch_1", params: { count: 3 } });

    for (const [index, stage] of [
      "read_image",
      "feature_card",
      "recipe",
      "script",
      "prompt",
    ].entries()) {
      addTwoPhasePromoTask(db, {
        id: `clip-phase1-complete-${stage}`,
        clipId: "clip-phase1-complete",
        phase: "phase1",
        stage: stage as PromoTwoPhaseStage,
        state: "succeeded",
        createdAt: index + 1,
      });
    }
    for (const [index, stage] of [
      "first_frame",
      "ai_video",
      "composite",
      "overlay",
      "delivery_gate",
    ].entries()) {
      addTwoPhasePromoTask(db, {
        id: `clip-phase1-complete-phase2-${stage}`,
        clipId: "clip-phase1-complete",
        phase: "phase2",
        stage: stage as PromoTwoPhaseStage,
        state: "succeeded",
        createdAt: index + 50,
      });
    }
    for (const [index, stage] of [
      "read_image",
      "feature_card",
      "recipe",
      "script",
      "prompt",
    ].entries()) {
      addTwoPhasePromoTask(db, {
        id: `clip-phase1-resume-${stage}`,
        clipId: "clip-phase1-resume",
        phase: "phase1",
        stage: stage as PromoTwoPhaseStage,
        state: stage === "script" ? "cancelled" : "succeeded",
        createdAt: index + 10,
      });
    }
    for (const [index, stage] of [
      "read_image",
      "feature_card",
      "recipe",
      "script",
      "prompt",
    ].entries()) {
      addTwoPhasePromoTask(db, {
        id: `clip-phase2-resume-phase1-${stage}`,
        clipId: "clip-phase2-resume",
        phase: "phase1",
        stage: stage as PromoTwoPhaseStage,
        state: "succeeded",
        createdAt: index + 20,
      });
    }
    for (const [index, stage] of [
      "first_frame",
      "ai_video",
      "composite",
      "overlay",
      "delivery_gate",
    ].entries()) {
      addTwoPhasePromoTask(db, {
        id: `clip-phase2-resume-${stage}`,
        clipId: "clip-phase2-resume",
        phase: "phase2",
        stage: stage as PromoTwoPhaseStage,
        state: stage === "overlay" ? "cancelled" : "succeeded",
        createdAt: index + 30,
      });
    }

    const taskCenter = new TaskCenter(db);
    stopBatch(db, context, "batch_1", taskCenter);
    const taskCountBeforeResume = taskCenter.list("p").length;

    const resumed = resumeBatch(db, context, "batch_1", taskCenter);

    expect(resumed).toMatchObject({ ok: true, value: { state: "pending", stopRequested: false } });
    expect(taskCenter.list("p").length).toBe(taskCountBeforeResume + 2);
    expect(
      taskCenter
        .list("p", ["pending"])
        .filter((task) => task.payload?.batchId === "batch_1")
        .map((task) => ({
          clipId: task.payload?.clipId,
          phase: task.payload?.phase,
          stage: task.payload?.stage,
        }))
        .sort((left, right) => String(left.clipId).localeCompare(String(right.clipId))),
    ).toEqual([
      { clipId: "clip-phase1-resume", phase: "phase1", stage: "script" },
      { clipId: "clip-phase2-resume", phase: "phase2", stage: "overlay" },
    ]);
    expect(
      taskCenter
        .list("p")
        .filter(
          (task) =>
            task.payload?.clipId === "clip-phase1-complete" &&
            task.state === "succeeded" &&
            ["feature_card", "script", "prompt"].includes(String(task.payload?.stage)),
        ),
    ).toHaveLength(3);
    expect(
      taskCenter
        .list("p")
        .filter(
          (task) =>
            task.payload?.clipId === "clip-phase2-resume" &&
            task.state === "succeeded" &&
            task.payload?.stage === "delivery_gate",
        ),
    ).toHaveLength(1);

    const repeated = resumeBatch(
      db,
      { ...context, operationId: "op-resume-two-phase-repeat" },
      "batch_1",
      taskCenter,
    );
    expect(repeated).toMatchObject({ ok: true, reused: true });
    expect(taskCenter.list("p").length).toBe(taskCountBeforeResume + 2);
  });

  describe("E-05 production run binding", () => {
    it("rejects new-style batches without a productionRunId when pipelineVersion is set", () => {
      const db = makeDb();
      const result = createPromoBatchRun(db, context, {
        id: "batch_prod_fail",
        params: {},
        pipelineVersion: "2.0",
      });
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
        message: "production batches must specify a productionRunId",
      });
      expect(db.select().from(promoBatchRuns).all()).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ id: "batch_prod_fail" })]),
      );
    });

    it("accepts new-style batches with both pipelineVersion and productionRunId", () => {
      const db = makeDb();
      const result = createPromoBatchRun(db, context, {
        id: "batch_prod_ok",
        params: {},
        pipelineVersion: "2.0",
        productionRunId: "run_prod_1",
      });
      expect(result).toMatchObject({ ok: true });
      const saved = db
        .select()
        .from(promoBatchRuns)
        .where(eq(promoBatchRuns.id, "batch_prod_ok"))
        .get();
      expect(saved).toBeTruthy();
      expect(saved?.params).toMatchObject({
        pipelineVersion: "2.0",
        productionRunId: "run_prod_1",
      });
      expect(isProductionRunBatch(saved!)).toBe(true);
      expect(isLegacyBatch(saved!)).toBe(false);
    });

    it("accepts legacy batches without pipelineVersion or productionRunId", () => {
      const db = makeDb();
      const result = createPromoBatchRun(db, context, {
        id: "batch_legacy",
        params: { mode: "generate", count: 3 },
      });
      expect(result).toMatchObject({ ok: true });
      const saved = db
        .select()
        .from(promoBatchRuns)
        .where(eq(promoBatchRuns.id, "batch_legacy"))
        .get();
      expect(saved).toBeTruthy();
      expect(isProductionRunBatch(saved!)).toBe(false);
      expect(isLegacyBatch(saved!)).toBe(true);
    });

    it("marks a batch as production-run only when productionRunId is present", () => {
      const db = makeDb();
      createPromoBatchRun(db, context, {
        id: "batch_check_prod",
        params: {},
        productionRunId: "run_check",
      });
      const saved = db
        .select()
        .from(promoBatchRuns)
        .where(eq(promoBatchRuns.id, "batch_check_prod"))
        .get();
      expect(saved).toBeTruthy();
      expect(isProductionRunBatch(saved!)).toBe(true);
      expect(isLegacyBatch(saved!)).toBe(false);
    });

    it("correctly identifies a batch with only pipelineVersion as not a production-run batch", () => {
      const db = makeDb();
      // This batch would be rejected by createPromoBatchRun, but we can still
      // insert it directly to test the helper function behaviour.
      db.insert(promoBatchRuns)
        .values({
          id: "batch_partial",
          projectId: "p",
          name: "Partial",
          params: { pipelineVersion: "2.0" },
          state: "pending",
          stopRequested: false,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      const saved = db
        .select()
        .from(promoBatchRuns)
        .where(eq(promoBatchRuns.id, "batch_partial"))
        .get();
      expect(saved).toBeTruthy();
      expect(isProductionRunBatch(saved!)).toBe(false);
      expect(isLegacyBatch(saved!)).toBe(true);
    });
  });

  it("aggregates twenty manual outcomes, skips blank metrics, and persists reusable feedback", () => {
    const db = makeDb();
    createPromoBatchRun(db, context, { id: "batch_1", params: { count: 20 } });

    let lastResult: ReturnType<typeof recordOutcome> | undefined;
    for (let index = 0; index < 20; index += 1) {
      const isMystery = index < 12;
      const isPartial = index < 8;
      lastResult = recordOutcome(
        db,
        { ...context, operationId: `op-outcome-${index}` },
        outcome(
          index,
          isMystery ? "mystery" : "direct",
          isMystery ? "hero-a" : "hero-b",
          isPartial
            ? {
                retention3s: null,
                completionRate: 40,
                ctr: null,
                ipm: 10,
                roas: null,
              }
            : isMystery
              ? { retention3s: 60, completionRate: 40, ctr: 3, ipm: 10, roas: 2.5 }
              : { retention3s: 30, completionRate: 20, ctr: 1, ipm: 2, roas: 1 },
        ),
      );
    }

    expect(lastResult).toMatchObject({ ok: true });
    if (!lastResult?.ok) throw new Error(lastResult?.message ?? "recordOutcome failed");

    const hookGroups = lastResult.value.aggregates.hookType;
    expect(hookGroups.map((group) => group.value)).toEqual(["mystery", "direct"]);
    expect(hookGroups[0]).toMatchObject({
      value: "mystery",
      sampleCount: 12,
      metricSamples: {
        retention3s: 4,
        completionRate: 12,
        ctr: 4,
        ipm: 12,
        roas: 4,
      },
      averages: {
        retention3s: 60,
        completionRate: 40,
        ctr: 3,
        ipm: 10,
        roas: 2.5,
      },
    });
    expect(lastResult.value.weightsByTag.castRoles).toMatchObject({
      "hero-a": expect.any(Number),
      "hero-b": expect.any(Number),
    });
    expect(lastResult.value.weightsByTag.castRoles["hero-a"]).toBeGreaterThan(
      lastResult.value.weightsByTag.castRoles["hero-b"] ?? 0,
    );

    const aggregateMemory = db
      .select()
      .from(creativeMemory)
      .all()
      .filter((row) => row.kind === "promo_outcome_aggregate")
      .at(-1);
    expect(aggregateMemory).toBeTruthy();
    const persisted = JSON.parse(aggregateMemory?.content ?? "{}");
    expect(persisted.version).toBe(1);
    expect(persisted.aggregates.hookType[0]?.value).toBe("mystery");
    expect(persisted.weightsByTag.castRoles["hero-a"]).toEqual(expect.any(Number));
  });
});
