/**
 * `promoClipPipeline` 的状态机与并发边界守卫：状态推进跑运行时断言，并发原语用源码文本断言。
 *
 * 为何用源码断言：「批次不得绕过池自行开并发」这条约束一旦违反，状态机用例照样能跑绿，
 * 只有扫源码才能发现私开的 `Promise.all`、自建 Worker 池或引入 `p-limit` 这类并发原语。
 * 被扫描文件（改它的注释前先读本文件）：`./promoClipPipeline.ts`，注释里也不要写出被否定
 * 断言的文本形态。
 * 守护的契约：同一媒体目标同时只有一个活动任务，serial key 由 `schedulerPolicy` 生成、形如
 * `media:video:<projectId>:promo_clip_target:<episodeId>:<aspect>:<rowId>`；每个阶段只推进一个
 * 已注册任务；连续性检查在 start 与 video 阶段前各做一次，取不到连续性就
 * `blocked: continuity_unavailable`，不得建 video 任务。
 * 来源：`docs/designs/2026-08-06-游戏宣发视频制作流程设计.md`（批次不得绕过池自行开并发）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb, projects, runMigrations, scriptEpisodes, users } from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import {
  buildPromoDeliveryPlan,
  buildPromoHookSwapPlan,
  buildPromoLocaleVariants,
  classifyPromoClipFailure,
  createPromoBatchPipeline,
  createPromoClipPipeline,
  createPromoClipTask,
  createPromoHookSwapState,
  generatePromoHook,
  getPromoBatchTerminalState,
  regeneratePromoHook,
  tagPromoHook,
} from "./promoClipPipeline";
import { buildPoolPolicy } from "./schedulerPolicy";

const validClipBrief = {
  id: "clip-1",
  title: "The gate opens",
  narrativeStyleId: "promo-narrative-cinematic-teaser",
  sceneStyleId: "style-cinematic",
  hookType: "mystery",
  durationSec: 15,
  aspects: ["16:9", "9:16"],
  cta: "Play now",
  purpose: "ua_creative",
  gameplayProofAssetId: "asset-gameplay-1",
  gameplayProofAtSec: 2,
  gameplayProofProvenance: "imported",
} as const;

function makeContinuityDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "user_1", name: "User", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project_1",
      userId: "user_1",
      name: "Promo",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "episode_ready",
      projectId: "project_1",
      episode: 1,
      continuityEnforcement: "off",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function advanceToVideo(pipeline: ReturnType<typeof createPromoClipPipeline>) {
  pipeline.start();
  while (pipeline.state.stage !== "video") {
    const taskId = pipeline.state.activeTaskId;
    if (!taskId) throw new Error(`expected active task at ${pipeline.state.stage}`);
    pipeline.onTaskSucceeded(taskId);
  }
}

describe("promo clip pipeline state machine", () => {
  it("rechecks continuity at start and immediately before the video stage", () => {
    const db = makeContinuityDb();
    const created: string[] = [];
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_continuity",
      brief: validClipBrief,
      continuity: { db, episodeId: "episode_ready" },
      createTask: (input) => {
        created.push(input.stage);
        return { id: `task_${input.stage}` };
      },
    });

    pipeline.start();
    while (pipeline.state.stage !== "track_prompt") {
      const taskId = pipeline.state.activeTaskId;
      if (!taskId) throw new Error("expected active promo task");
      pipeline.onTaskSucceeded(taskId);
    }
    db.delete(scriptEpisodes).run();
    pipeline.onTaskSucceeded(pipeline.state.activeTaskId ?? "");

    expect(pipeline.state).toMatchObject({
      stage: "blocked",
      blockedReason: "continuity_unavailable",
    });
    expect(created).not.toContain("video");
  });

  it("reuses one active task when two batches select the same media target", () => {
    const db = makeContinuityDb();
    const policy = buildPoolPolicy(db);
    const taskCenter = new TaskCenter(db, { policy });
    const target = {
      projectId: "project_1",
      clipId: "clip_1",
      scriptEpisodeId: "episode_ready",
      aspectRatio: "16:9" as const,
      storyboardRowId: "storyboard_row_1",
      stage: "video" as const,
      type: "video_generation" as const,
      model: "video-model",
      continuity: { db, episodeId: "episode_ready" },
    };

    const first = createPromoClipTask(taskCenter, { ...target, batchId: "batch_a" });
    const second = createPromoClipTask(taskCenter, { ...target, batchId: "batch_b" });

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(taskCenter.list("project_1", ["pending", "running"])).toHaveLength(1);
    expect(policy.serialKey?.(first.task)).toBe(
      "media:video:project_1:promo_clip_target:episode_ready:16:9:storyboard_row_1",
    );
  });

  it("does not create a private pool or Promise.all concurrency primitive", () => {
    const source = readFileSync(new URL("./promoClipPipeline.ts", import.meta.url), "utf8");

    expect(source).not.toMatch(/\bPromise\.all\s*\(/);
    expect(source).not.toMatch(/\bnew\s+(?:Worker|Thread|TaskPool|WorkerPool|ThreadPool)\b/);
    expect(source).not.toMatch(/\b(?:p-limit|piscina|PromisePool)\b/i);
  });

  it("advances one registered worker task per stage after the prior task succeeds", () => {
    const created: Array<{ id: string; stage: string; type: string }> = [];
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      createTask: (input) => {
        const task = { id: `task_${created.length + 1}`, stage: input.stage, type: input.type };
        created.push(task);
        return task;
      },
    });

    expect(pipeline.state.stage).toBe("briefed");
    pipeline.start();
    while (pipeline.state.activeTaskId) {
      pipeline.onTaskSucceeded(pipeline.state.activeTaskId);
    }

    expect(pipeline.state.stage).toBe("done");
    expect(created).toHaveLength(6);
    expect(created.map((task) => task.stage)).toEqual([
      "script",
      "shooting_plan",
      "storyboard",
      "keyframe",
      "track_prompt",
      "video",
    ]);
    expect(created.map((task) => task.type)).toEqual([
      "creative_document_generation",
      "creative_document_generation",
      "creative_document_generation",
      "storyboard_image_generation",
      "prompt_generation",
      "video_generation",
    ]);
  });

  it("moves the clip to blocked and creates no downstream task when a task fails", () => {
    const created: Array<{ id: string; stage: string; type: string }> = [];
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      createTask: (input) => {
        const task = { id: `task_${created.length + 1}`, stage: input.stage, type: input.type };
        created.push(task);
        return task;
      },
    });

    pipeline.start();
    pipeline.onTaskFailed(created[0]?.id ?? "missing", "missing_input");

    expect(pipeline.state).toMatchObject({ stage: "blocked", blockedReason: "missing_input" });
    expect(created).toHaveLength(1);
  });

  it("B6-1 completes the batch when every clip reaches done", () => {
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      createTask: ({ stage }) => ({ id: `${stage}-task` }),
    });
    pipeline.start();
    while (pipeline.state.activeTaskId) {
      pipeline.onTaskSucceeded(pipeline.state.activeTaskId);
    }

    expect(pipeline.state.stage).toBe("done");
    expect(getPromoBatchTerminalState([pipeline.state])).toBe("completed");
  });

  it("B6-2 retries transient network, timeout, and 5xx failures through the task center", () => {
    for (const reason of [
      Object.assign(new Error("network failed"), { code: "network_error" }),
      Object.assign(new Error("request timed out"), { code: "timeout" }),
      Object.assign(new Error("bad gateway"), { status: 502 }),
    ]) {
      expect(classifyPromoClipFailure(reason)).toBe("transient");
    }

    let retryCount = 0;
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      createTask: ({ stage }) => ({ id: `${stage}-task` }),
      retryTask: () => {
        retryCount += 1;
        return { id: "video-task", retryCount, maxRetries: 2, state: "pending" as const };
      },
    });
    advanceToVideo(pipeline);
    expect(pipeline.state.maxRetries).toBe(2);

    pipeline.onTaskFailed("video-task", Object.assign(new Error("bad gateway"), { status: 502 }));
    expect(pipeline.state).toMatchObject({
      stage: "video",
      retryCount: 1,
      activeTaskId: "video-task",
    });
    pipeline.onTaskSucceeded("video-task");

    expect(pipeline.state.stage).toBe("done");
    expect(getPromoBatchTerminalState([pipeline.state])).toBe("completed");
  });

  it("B6-3 blocks after maxRetries and leaves the batch completed_with_failures", () => {
    let retryCount = 0;
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      maxRetries: 2,
      createTask: ({ stage }) => ({ id: `${stage}-task` }),
      retryTask: () => {
        retryCount += 1;
        return { id: "video-task", retryCount, maxRetries: 2, state: "pending" as const };
      },
    });
    advanceToVideo(pipeline);

    for (const expectedRetryCount of [1, 2]) {
      pipeline.onTaskFailed(
        "video-task",
        Object.assign(new Error("upstream unavailable"), { status: 503 }),
      );
      expect(pipeline.state.retryCount).toBe(expectedRetryCount);
    }
    pipeline.onTaskFailed(
      "video-task",
      Object.assign(new Error("upstream unavailable"), { status: 503 }),
    );

    expect(pipeline.state).toMatchObject({ stage: "blocked", retryCount: 2 });
    expect(getPromoBatchTerminalState([pipeline.state])).toBe("completed_with_failures");
  });

  it("B6-4 blocks deterministic failures immediately with retryCount zero", () => {
    for (const code of [
      "model_not_configured",
      "dependency_missing",
      "invalid_input",
      "unauthorized",
      "quota_exceeded",
    ]) {
      expect(classifyPromoClipFailure(new Error(code))).toBe("deterministic");
    }

    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_1",
      brief: validClipBrief,
      createTask: ({ stage }) => ({ id: `${stage}-task` }),
      retryTask: () => {
        throw new Error("must not retry deterministic failures");
      },
    });
    advanceToVideo(pipeline);
    pipeline.onTaskFailed("video-task", new Error("model_not_configured"));

    expect(pipeline.state).toMatchObject({
      stage: "blocked",
      blockedReason: "model_not_configured",
      retryCount: 0,
    });

    const healthy = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_2",
      brief: { ...validClipBrief, id: "clip-2" },
      createTask: ({ stage }) => ({ id: `${stage}-task` }),
    });
    healthy.start();
    while (healthy.state.activeTaskId) healthy.onTaskSucceeded(healthy.state.activeTaskId);
    expect(getPromoBatchTerminalState([pipeline.state, healthy.state])).toBe(
      "completed_with_failures",
    );
  });

  it("blocks a clip without gameplay proof before the first downstream task", () => {
    let created = 0;
    const pipeline = createPromoClipPipeline({
      projectId: "project_1",
      clipId: "clip_without_proof",
      brief: { ...validClipBrief, gameplayProofAssetId: undefined, gameplayProofAtSec: undefined },
      createTask: () => {
        created += 1;
        return { id: `task_${created}` };
      },
    });

    pipeline.start();

    expect(pipeline.state).toMatchObject({
      stage: "blocked",
      blockedReason: "gameplay_proof_required",
    });
    expect(created).toBe(0);
  });
});

describe("promo delivery locale fan-out", () => {
  it("generates one video task per clip/aspect and one composite per locale", () => {
    const plan = buildPromoDeliveryPlan({
      clipIds: ["clip_1", "clip_2"],
      aspects: ["16:9", "9:16"],
      locales: ["zh", "en"],
    });

    expect(plan.videoTasks).toHaveLength(4);
    expect(plan.videoTasks.every((task) => task.type === "video_generation")).toBe(true);
    expect(plan.compositeTasks).toHaveLength(8);
    expect(plan.compositeTasks.every((task) => task.type === "video_composite")).toBe(true);
    expect(
      plan.compositeTasks
        .filter((task) => task.clipId === "clip_1" && task.aspect === "16:9")
        .map((task) => task.sourceVideoTaskKey),
    ).toEqual(["video:clip_1:16:9", "video:clip_1:16:9"]);
  });

  it("reuses video bytes while making audio and overlays locale-specific", () => {
    const variants = buildPromoLocaleVariants({
      clipId: "clip_1",
      aspect: "16:9",
      videoBytes: new Uint8Array([1, 2, 3]),
      audioByLocale: { zh: new Uint8Array([4]), en: new Uint8Array([5]) },
      overlayTextByLocale: { zh: "立即体验", en: "Play now" },
      locales: ["zh", "en"],
    });

    expect(variants.map((variant) => [...variant.videoBytes])).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
    expect(variants.map((variant) => [...variant.audioBytes])).toEqual([[4], [5]]);
    expect(variants.map((variant) => variant.overlayText)).toEqual(["立即体验", "Play now"]);
  });
});

describe("promo hook-swap independent generation", () => {
  it("一个 body 配三个独立 hook 生成三条成片计划并复用同一 body", () => {
    const bodyBytes = new Uint8Array([1, 2, 3]);
    const hooks = ["hook-a", "hook-b", "hook-c"].map((id, index) =>
      generatePromoHook({
        id,
        tags: { hookType: id },
        generate: () => new Uint8Array([10 + index]),
      }),
    );
    const state = createPromoHookSwapState({ bodyBytes, hooks });

    const plan = buildPromoHookSwapPlan({
      bodyPath: "/assets/body.mp4",
      hooks: state.hooks.map((hook) => ({
        id: hook.id,
        path: `/assets/${hook.id}.mp4`,
        tags: hook.tags,
      })),
      outputPathFor: (hook) => `/exports/${hook.id}.mp4`,
    });

    expect(plan).toHaveLength(3);
    expect(plan.map((item) => item.bodyPath)).toEqual([
      "/assets/body.mp4",
      "/assets/body.mp4",
      "/assets/body.mp4",
    ]);
    expect(plan.map((item) => item.hookId)).toEqual(["hook-a", "hook-b", "hook-c"]);
    expect(plan.map((item) => item.tags.hookType)).toEqual(["hook-a", "hook-b", "hook-c"]);
  });

  it("单独重生成并打标一个 hook 时 body 与其它 hook 均不变", () => {
    const first = generatePromoHook({
      id: "hook-a",
      tags: { hookType: "mystery" },
      generate: () => new Uint8Array([1]),
    });
    const second = generatePromoHook({
      id: "hook-b",
      tags: { hookType: "challenge" },
      generate: () => new Uint8Array([2]),
    });
    const bodyBytes = new Uint8Array([7, 8, 9]);
    const state = createPromoHookSwapState({ bodyBytes, hooks: [first, second] });
    const tagged = tagPromoHook(state, "hook-b", { campaign: "round-2" });
    const regenerated = regeneratePromoHook(tagged, "hook-b", () => new Uint8Array([20, 21]));

    expect(regenerated.bodyBytes).toBe(bodyBytes);
    expect(regenerated.hooks[0]).toBe(first);
    expect(regenerated.hooks[0]?.bytes).toEqual(new Uint8Array([1]));
    expect(regenerated.hooks[1]?.bytes).toEqual(new Uint8Array([20, 21]));
    expect(regenerated.hooks[1]?.tags).toEqual({ hookType: "challenge", campaign: "round-2" });
  });

  it("拒绝超过五个 hook，避免队列按片段数爆炸", () => {
    const hooks = Array.from({ length: 6 }, (_, index) =>
      generatePromoHook({
        id: `hook-${index}`,
        tags: { hookType: `type-${index}` },
        generate: () => new Uint8Array([index]),
      }),
    );

    expect(() => createPromoHookSwapState({ bodyBytes: new Uint8Array([1]), hooks })).toThrowError(
      "promo_hook_count_exceeded",
    );
  });
});

describe("promo two-phase batch pipeline", () => {
  it("keeps healthy clips running when continuity denies another clip", async () => {
    const db = makeContinuityDb();
    const started: string[] = [];
    const pipeline = createPromoBatchPipeline({
      projectId: "project_1",
      continuityDb: db,
      clips: [
        { clipId: "healthy", episodeId: "episode_ready" },
        { clipId: "blocked", episodeId: "episode_missing" },
      ],
      runTask: (task) => {
        started.push(task.clipId);
      },
    });

    const result = await pipeline.run();

    expect(result.clips.healthy).toMatchObject({ phase1: "completed", phase2: "completed" });
    expect(result.clips.blocked).toMatchObject({
      phase1: "blocked",
      phase2: "blocked",
      blockedReason: "continuity_unavailable",
    });
    expect(started).toContain("healthy");
    expect(started).not.toContain("blocked");
  });

  it("相1未全批完成时不启动相2，远端任务仍按相序执行", async () => {
    const started: Array<{ clipId: string; phase: string; stage: string }> = [];
    let releaseFirstPrompt!: () => void;
    const firstPromptReached = new Promise<void>((resolve) => {
      releaseFirstPrompt = resolve;
    });
    let firstPromptStarted!: () => void;
    const firstPromptStartedPromise = new Promise<void>((resolve) => {
      firstPromptStarted = resolve;
    });

    const pipeline = createPromoBatchPipeline({
      clips: [{ clipId: "clip_a" }, { clipId: "clip_b" }],
      providerFor: () => ({ provider: "remote" as const }),
      runTask: async (task) => {
        started.push({ clipId: task.clipId, phase: task.phase, stage: task.stage });
        if (task.clipId === "clip_a" && task.stage === "prompt") {
          firstPromptStarted();
          await firstPromptReached;
        }
      },
    });

    const running = pipeline.run();
    await firstPromptStartedPromise;
    expect(started.every((task) => task.phase === "phase1")).toBe(true);
    releaseFirstPrompt();

    const result = await running;
    expect(result.phase).toBe("done");
    expect(started.findIndex((task) => task.phase === "phase2")).toBeGreaterThan(
      started.findIndex((task) => task.clipId === "clip_b" && task.stage === "prompt"),
    );
  });

  it("相1 blocked 片段不进入相2队列", async () => {
    const started: Array<{ clipId: string; phase: string; stage: string }> = [];
    const pipeline = createPromoBatchPipeline({
      clips: [{ clipId: "blocked_clip" }, { clipId: "healthy_clip" }],
      providerFor: () => ({ provider: "remote" as const }),
      runTask: async (task) => {
        started.push({ clipId: task.clipId, phase: task.phase, stage: task.stage });
        if (task.clipId === "blocked_clip" && task.stage === "feature_card") {
          throw new Error("feature_card_failed");
        }
      },
    });

    const result = await pipeline.run();

    expect(result.clips.blocked_clip).toMatchObject({ phase1: "blocked", phase2: "blocked" });
    expect(result.clips.healthy_clip).toMatchObject({ phase1: "completed", phase2: "completed" });
    expect(
      started.filter((task) => task.clipId === "blocked_clip" && task.phase === "phase2"),
    ).toEqual([]);
    expect(
      started.filter((task) => task.clipId === "healthy_clip" && task.phase === "phase2"),
    ).toHaveLength(5);
  });

  it("本地端点在相内持锁并在跨相时释放", async () => {
    let signalFirstPhase1Started!: () => void;
    const firstPhase1Started = new Promise<void>((resolve) => {
      signalFirstPhase1Started = resolve;
    });
    let releaseFirstPhase1!: () => void;
    const firstPhase1Gate = new Promise<void>((resolve) => {
      releaseFirstPhase1 = resolve;
    });
    let releaseFirstPhase2!: () => void;
    const firstPhase2Gate = new Promise<void>((resolve) => {
      releaseFirstPhase2 = resolve;
    });
    let secondPhase1TaskStarted = false;

    const first = createPromoBatchPipeline({
      clips: [{ clipId: "first" }],
      providerFor: (task) =>
        task.phase === "phase1"
          ? { provider: "local" as const, endpoint: "lmstudio" as const }
          : { provider: "remote" as const },
      leaseOptions: { switchWaitMs: 0, timeoutMs: 1_000 },
      runTask: async (task) => {
        if (task.phase === "phase1" && task.stage === "read_image") {
          signalFirstPhase1Started();
          await firstPhase1Gate;
        }
        if (task.phase === "phase2" && task.stage === "first_frame") await firstPhase2Gate;
      },
    });
    const second = createPromoBatchPipeline({
      clips: [{ clipId: "second" }],
      providerFor: (task) =>
        task.phase === "phase1"
          ? { provider: "local" as const, endpoint: "comfyui" as const }
          : { provider: "remote" as const },
      leaseOptions: { switchWaitMs: 0, timeoutMs: 1_000 },
      runTask: async (task) => {
        if (task.phase === "phase1") secondPhase1TaskStarted = true;
      },
    });

    const firstRun = first.run();
    await firstPhase1Started;
    const secondRun = second.run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondPhase1TaskStarted).toBe(false);

    releaseFirstPhase1();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondPhase1TaskStarted).toBe(true);

    releaseFirstPhase2();
    await expect(firstRun).resolves.toMatchObject({ phase: "done" });
    await expect(secondRun).resolves.toMatchObject({ phase: "done" });
  });
});
