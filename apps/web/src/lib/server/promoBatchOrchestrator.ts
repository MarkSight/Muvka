/**
 * 宣发批次的编排：订阅任务中心事件，按阶段往下游派活，并在批次收口时落终态。
 *
 * 本模块是旧式（E-05 之前）批次流水线的推进者：一个任务的终态事件触发下一次建任务，
 * 依次走过 script → shooting_plan → storyboard → keyframe → track_prompt → video → composite → delivery_gate。
 * 数据通道：`context.ts` 注册的任务事件观察者 → 本模块 → 下一阶段任务 / 批次终态。
 * 边界：本模块只建任务与写批次终态，不执行生成、不动媒体字节；新式批次的质量判定交给 production reconciler。
 * 幂等与去重：
 *   1. 每个阶段都先用 `activePipelineTask` 找同批次、同片段、同阶段的活动任务，命中就不重复建。
 *   2. 建任务一律走 `createOrReuseActive`；同一媒体目标只有一行活动任务，跨批次也复用（任务身份的
 *      serial key 由媒体目标决定，批次只是编排元数据）。
 *   3. 交付门额外跳过已有成功门任务的片段；取消/失败事件只影响批次终态，不删除已建任务。
 * 失败语义：任一阶段不再往下派活；派活过程本身抛错时把批次收成 `completed_with_failures`，不让批次
 * 永远停在运行中——`replayPromoBatchHandoffs` 用来在修好原因后补跑已成功阶段的下游交接。
 * 不变量：被 `dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，注释里不得写出表写入调用形态。
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  materializeForProvider,
  mediaCandidates,
  projects,
  promoBatchRuns,
  scriptWorkspaces,
  storyboards,
  tasks,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { newId } from "@markartland/shared";
import type { TaskCenter, TaskChangeEvent, TaskRow } from "@markartland/tasks";
import { and, asc, desc, eq } from "drizzle-orm";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";
import { enqueueCreativeDocumentGeneration } from "./creativeDocumentTasks";
import {
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";
import { finalizePromoBatchRun } from "./dataObjects/promoBatchCommands";
import { isProductionRunBatch } from "./dataObjects/promoBatchCommands";
import { commitClipPlanRow } from "./dataObjects/scriptEpisodeCommands";
import { defaultModelRefForKind } from "./defaultModels";
import { selectMediaCandidate } from "./mediaCandidates";
import { parseClipPlanRows } from "./promoClipPlan";
import { enqueueObjectPromptGeneration } from "./promptGeneration";
import { storageRoot } from "./storage";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "./taskCreationPolicy";
import { buildEpisodeTracks, hasEpisodeTracks } from "./trackBuild";
import { DELIVERY_GATE_CHECK_IDS } from "./workers";

type PipelineStage =
  | "recipe"
  | "script"
  | "shooting_plan"
  | "storyboard"
  | "keyframe"
  | "track_prompt"
  | "video"
  | "composite"
  | "delivery_gate";

/**
 * 挂在任务 payload 上的流水线血统：靠它把任务行归回批次、片段与阶段。
 * `storyboardId`/`trackId` 只有到相应阶段才有；`phaseStage` 是相位内的阶段名（与 `stage` 不一定同名）。
 */
interface PipelineMetadata {
  pipeline: "game_promo_clip";
  batchId: string;
  clipId: string;
  scriptEpisodeId: string;
  stage: PipelineStage;
  storyboardId?: string;
  trackId?: string;
  phase: "phase1" | "phase2";
  phaseStage: string;
}

/** 给血统补上相位与相位内阶段名；`base` 里已有的字段不动。 */
function stageMetadata(
  base: Omit<PipelineMetadata, "phase" | "phaseStage">,
  phase: "phase1" | "phase2",
  phaseStage: string,
): PipelineMetadata {
  return { ...base, phase, phaseStage };
}

/**
 * 从任务 payload 还流血统；不是本流水线的任务返回 null。
 *
 * 字段缺失、阶段名不认识、phase 不是 `phase1`/`phase2` 都按「不属于本流水线」处理——
 * 宁可漏推一个阶段，也不要拿半个 payload 去建错任务。`storyboardId`/`trackId` 允许缺省。
 */
function pipelineMetadata(task: TaskRow): PipelineMetadata | null {
  const payload = payloadOf(task);
  if (payload.pipeline !== "game_promo_clip") return null;
  const batchId = text(payload.batchId);
  const clipId = text(payload.clipId);
  const scriptEpisodeId = text(payload.scriptEpisodeId);
  const stage = text(payload.stage);
  const phase =
    payload.phase === "phase2" ? "phase2" : payload.phase === "phase1" ? "phase1" : null;
  const phaseStage = text(payload.phaseStage);
  const storyboardId = text(payload.storyboardId);
  const trackId = text(payload.trackId);
  if (!batchId || !clipId || !scriptEpisodeId || !stage || !phase || !phaseStage) return null;
  if (
    ![
      "recipe",
      "script",
      "shooting_plan",
      "storyboard",
      "keyframe",
      "track_prompt",
      "video",
      "composite",
      "delivery_gate",
    ].includes(stage)
  ) {
    return null;
  }
  return {
    pipeline: "game_promo_clip",
    batchId,
    clipId,
    scriptEpisodeId,
    stage: stage as PipelineStage,
    phase,
    phaseStage,
    ...(storyboardId ? { storyboardId } : {}),
    ...(trackId ? { trackId } : {}),
  };
}

function payloadOf(task: TaskRow): Record<string, unknown> {
  return task.payload && typeof task.payload === "object" ? task.payload : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 读取批次行上冻结的连续性确认（actor + reason）。
 *
 * 三个字段齐全且 `confirmed` 为 true 才算确认过；缺字段、空字符串都按未确认处理，
 * 由下游的准入判定决定是放行还是报 `continuity_unavailable`。
 */
function batchContinuityConfirmation(
  db: MarkArtLandDb,
  batchId: string,
): { confirmed: boolean; actor?: string; reason?: string } {
  const batch = db
    .select({ params: promoBatchRuns.params })
    .from(promoBatchRuns)
    .where(eq(promoBatchRuns.id, batchId))
    .get();
  const confirmation = (batch?.params as Record<string, unknown> | undefined)
    ?.continuityConfirmation;
  if (!confirmation || typeof confirmation !== "object") return { confirmed: false };
  const value = confirmation as Record<string, unknown>;
  if (
    value.confirmed !== true ||
    typeof value.actor !== "string" ||
    !value.actor.trim() ||
    typeof value.reason !== "string" ||
    !value.reason.trim()
  ) {
    return { confirmed: false };
  }
  return { confirmed: true, actor: value.actor, reason: value.reason };
}

/**
 * 建图/建轨前先过连续性准入；不通过就抛错，让当前交接以失败收场。
 *
 * 抛出的 message 是准入的 code（如 `continuity_unavailable`），事件观察者会把它记进批次失败路径。
 * 未确认的连续性在准入层被拒，不在这里悄悄放行。
 */
function requirePromoTargetAdmission(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
  target:
    | { kind: "storyboard"; storyboardId: string }
    | { kind: "video_track"; videoTrackId: string },
): void {
  const confirmation = batchContinuityConfirmation(db, batchId);
  const admission = admitGenerationConsumer(db, { projectId, target, ...confirmation });
  if (!admission.ok) throw new Error(admission.code);
  if (admission.value.decision !== "ready") {
    throw new Error(admission.value.errorCode ?? "continuity_unavailable");
  }
}

/**
 * 给没有 `payload.batchId` 的老任务找回它属于哪个待处理批次。
 *
 * 判据：同项目、状态为 pending、params.mode 为 generate，且配方数（`generateCount` 或 `count`）
 * 与任务 payload 里的 `count` 一致（任务没带 count 时不过滤）。同项目多个候选取最新创建的那个。
 * 找不到返回 null，调用方据此放弃推进。
 */
function findLegacyBatch(db: MarkArtLandDb, task: TaskRow): string | null {
  const requestedCount = payloadOf(task).count;
  return (
    db
      .select()
      .from(promoBatchRuns)
      .where(eq(promoBatchRuns.projectId, task.projectId))
      .all()
      .filter((batch) => batch.state === "pending")
      .filter((batch) => {
        const params = batch.params as Record<string, unknown>;
        return (
          params.mode === "generate" &&
          (typeof requestedCount !== "number" ||
            params.generateCount === requestedCount ||
            params.count === requestedCount)
        );
      })
      .sort((left, right) => right.createdAt - left.createdAt)[0]?.id ?? null
  );
}

/**
 * 从 `clip_plan` 工作区取还没落地的配方行。
 *
 * 用任务 payload 里的 `existingRowIds` 过滤已处理过的行，再截取 `count` 条（至少 1 条）。
 * 这是「同一批配方被重复提交时不重复建剧集」的那道闸门。
 */
function newRecipeRows(db: MarkArtLandDb, task: TaskRow) {
  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(
      and(eq(scriptWorkspaces.projectId, task.projectId), eq(scriptWorkspaces.kind, "clip_plan")),
    )
    .get();
  const existing = new Set(
    Array.isArray(payloadOf(task).existingRowIds)
      ? (payloadOf(task).existingRowIds as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : [],
  );
  const requestedCount = payloadOf(task).count;
  const count = typeof requestedCount === "number" ? requestedCount : 1;
  return parseClipPlanRows(workspace?.structured)
    .filter((row) => !existing.has(row.id))
    .slice(0, Math.max(1, count));
}

/**
 * 把血统写回触发任务自己的 payload（在原有字段上合并）。
 *
 * 配方任务本身不属于任何片段阶段，这里是让它留下批次与首个片段的线索，供后续事件与重放找回上下文。
 */
function attachBatchLineage(db: MarkArtLandDb, task: TaskRow, metadata: PipelineMetadata): void {
  db.update(tasks)
    .set({ payload: { ...payloadOf(task), ...metadata } })
    .where(eq(tasks.id, task.id))
    .run();
}

/**
 * 配方生成成功后的第一跳：把新配方逐行落成剧集，再为每行排一个脚本任务。
 *
 * 批次 id 取 payload 里的 `batchId`，没有就走 {@link findLegacyBatch} 反查。配方行会先经
 * `commitClipPlanRow` 落到剧集（同一行重复提交由它保证幂等），任何一行提交失败都抛错。
 * 只有第一行会把血统写回配方任务；每个片段各排一个 `episode_script` 任务，都带 phase1/script 血统。
 */
function startFromRecipe(db: MarkArtLandDb, taskCenter: TaskCenter, task: TaskRow): void {
  const batchId = text(payloadOf(task).batchId) ?? findLegacyBatch(db, task);
  if (!batchId) return;
  const rows = newRecipeRows(db, task);
  if (rows.length === 0) throw new Error("promo_clip_recipe_missing");
  for (const [index, row] of rows.entries()) {
    const committed = commitClipPlanRow(db, task.projectId, row.id, batchId);
    if (!committed.ok) throw new Error(committed.error);
    const metadata = stageMetadata(
      {
        pipeline: "game_promo_clip",
        batchId,
        clipId: row.id,
        scriptEpisodeId: committed.episodeId,
        stage: "script",
      },
      "phase1",
      "script",
    );
    if (index === 0) {
      attachBatchLineage(
        db,
        task,
        stageMetadata(
          {
            pipeline: "game_promo_clip",
            batchId,
            clipId: row.id,
            scriptEpisodeId: committed.episodeId,
            stage: "recipe",
          },
          "phase1",
          "recipe",
        ),
      );
    }
    enqueueCreativeDocumentGeneration(db, taskCenter, task.projectId, {
      target: "episode_script",
      episodeId: committed.episodeId,
      metadata,
    });
  }
}

/**
 * 在项目的活动任务里找同一阶段的同一条交接；命中就不要再建任务。
 *
 * 比较的是批次的全部血统字段（含 `storyboardId`/`trackId`），避免把不同分镜或轨道的任务当成重复。
 */
function activePipelineTask(
  taskCenter: TaskCenter,
  projectId: string,
  metadata: PipelineMetadata,
): TaskRow | undefined {
  return taskCenter.list(projectId, ["pending", "running"]).find((candidate) => {
    const current = pipelineMetadata(candidate);
    return (
      current?.batchId === metadata.batchId &&
      current.clipId === metadata.clipId &&
      current.scriptEpisodeId === metadata.scriptEpisodeId &&
      current.stage === metadata.stage &&
      current.storyboardId === metadata.storyboardId &&
      current.trackId === metadata.trackId
    );
  });
}

/** 排一个创作文档任务（shooting_plan 或 storyboard_table），剧集与血统随 metadata 带上。 */
function enqueueCreativeStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  target: "shooting_plan" | "storyboard_table",
): void {
  enqueueCreativeDocumentGeneration(db, taskCenter, task.projectId, {
    target,
    episodeId: metadata.scriptEpisodeId,
    metadata,
  });
}

/**
 * 为一条视频轨排提示词任务；轨道不存在直接抛错。
 *
 * 模式由轨道当前提示词决定：已有文本走 `regenerate`，空提示词走 `generate`——所以重跑不会把
 * 用户手写的提示词当成空白覆盖。已有同阶段活动任务时直接返回，不重复建。
 */
function enqueueTrackPrompt(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  trackId: string,
): void {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error("promo_video_track_missing");
  const promptMetadata = stageMetadata(
    {
      pipeline: "game_promo_clip",
      batchId: metadata.batchId,
      clipId: metadata.clipId,
      scriptEpisodeId: metadata.scriptEpisodeId,
      stage: "track_prompt",
      ...(metadata.storyboardId ? { storyboardId: metadata.storyboardId } : {}),
      trackId,
    },
    "phase1",
    "prompt",
  );
  if (activePipelineTask(taskCenter, task.projectId, promptMetadata)) return;
  enqueueObjectPromptGeneration(
    db,
    taskCenter,
    task.projectId,
    {
      target: { kind: "video_track", id: trackId },
      mode: track.prompt.trim() ? "regenerate" : "generate",
    },
    { ...promptMetadata },
  );
}

/**
 * 分镜表生成成功后的扇出：先补建剧集轨道，再决定每个分镜是接着生首帧还是直接排轨道提示词。
 *
 * 顺序有讲究：`buildEpisodeTracks` 先补齐轨道行，缺轨道就抛 `promo_storyboard_tracks_missing`
 * （后面按分镜找轨道会找不到）；模型没配好也在这里就失败，不等到 worker。
 * 已生成成功（有 `imagePath` 且状态 succeeded）的分镜直接为它的每条轨道排提示词；
 * 其余分镜逐个预检连续性准入，再建 maxRetries 0 的首帧图像任务（失败即暴露，不自动重试），
 * 只有真正新建了任务才把分镜状态推到排队中。
 */
function queueStoryboardStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
): void {
  buildEpisodeTracks(db, task.projectId, metadata.scriptEpisodeId);
  if (!hasEpisodeTracks(db, task.projectId, metadata.scriptEpisodeId)) {
    throw new Error("promo_storyboard_tracks_missing");
  }
  const rows = db
    .select()
    .from(storyboards)
    .where(
      and(
        eq(storyboards.projectId, task.projectId),
        eq(storyboards.scriptEpisodeId, metadata.scriptEpisodeId),
      ),
    )
    .orderBy(asc(storyboards.order))
    .all();
  const model = defaultModelRefForKind(db, task.projectId, "image");
  if (!model) throw new Error("image_model_not_configured");
  for (const storyboard of rows) {
    if (!storyboard.imagePath || storyboard.generationState !== "succeeded") {
      requirePromoTargetAdmission(db, task.projectId, metadata.batchId, {
        kind: "storyboard",
        storyboardId: storyboard.id,
      });
    }
  }
  for (const storyboard of rows) {
    const relatedTracks = db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(
        and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.storyboardId, storyboard.id)),
      )
      .all();
    if (storyboard.imagePath && storyboard.generationState === "succeeded") {
      for (const relatedTrack of relatedTracks) {
        enqueueTrackPrompt(db, taskCenter, task, metadata, relatedTrack.id);
      }
      continue;
    }
    const imageMetadata = stageMetadata(
      {
        pipeline: "game_promo_clip",
        batchId: metadata.batchId,
        clipId: metadata.clipId,
        scriptEpisodeId: metadata.scriptEpisodeId,
        stage: "keyframe",
        storyboardId: storyboard.id,
      },
      "phase2",
      "first_frame",
    );
    if (activePipelineTask(taskCenter, task.projectId, imageMetadata)) continue;
    assertTaskEntrypoint("storyboard_image_generation", "worker_internal");
    const result = taskCenter.createOrReuseActive({
      projectId: task.projectId,
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: storyboard.id },
      model,
      description: `Generate clip ${metadata.clipId} first frame`,
      payload: {
        desc: { key: "promo_first_frame", params: { clip: metadata.clipId } },
        ...imageMetadata,
      },
      maxRetries: 0,
    });
    if (!result.reused) {
      transitionStoryboardGeneration(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        storyboard.id,
        "queue",
      );
    }
  }
}

/**
 * 提示词就绪后为轨道排视频生成任务。
 *
 * 用轨道自己记的模型，缺省才回落到项目默认视频模型；模型、连续性准入、任务入口任一项不过就抛错。
 * 任务绑定（`resolveProjectTaskBinding`）与 `maxRetries` 0 的老任务一样：建任务复用活动行，
 * 只有新建时才把轨道状态推到排队中。
 */
function queueVideoStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  trackId: string,
): void {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error("promo_video_track_missing");
  requirePromoTargetAdmission(db, task.projectId, metadata.batchId, {
    kind: "video_track",
    videoTrackId: trackId,
  });
  const model = track.model ?? defaultModelRefForKind(db, task.projectId, "video");
  if (!model) throw new Error("video_model_not_configured");
  const videoMetadata = stageMetadata(
    {
      pipeline: "game_promo_clip",
      batchId: metadata.batchId,
      clipId: metadata.clipId,
      scriptEpisodeId: metadata.scriptEpisodeId,
      stage: "video",
      trackId,
    },
    "phase2",
    "ai_video",
  );
  if (activePipelineTask(taskCenter, task.projectId, videoMetadata)) return;
  assertTaskEntrypoint("video_generation", "worker_internal");
  const binding = resolveProjectTaskBinding(db, task.projectId, {
    type: "video_generation",
    relatedObjectKind: "video_track",
    providerKind: "video",
  });
  const result = taskCenter.createOrReuseActive({
    projectId: task.projectId,
    type: "video_generation",
    relatedObject: { kind: "video_track", id: trackId },
    model,
    description: `Generate clip ${metadata.clipId} video`,
    payload: {
      desc: { key: "promo_video", params: { clip: metadata.clipId } },
      ...videoMetadata,
      ...binding,
    },
    maxRetries: 0,
  });
  if (!result.reused) {
    transitionTrackGeneration(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      trackId,
      "queue",
    );
  }
}

/**
 * 视频任务成功后合成可交付成片。
 *
 * 输入取轨道当前选中的视频候选；候选缺失或没落盘路径抛 `promo_video_candidate_missing`。
 * 已有成功的合成候选就直接跳去交付门，不重复合成——重跑的成本比读一次候选高得多。
 * 合成任务在 storage 的 `videos` 目录写新文件（`0o700`），输入按段材化给 provider，硬切拼接、
 * 无叠加层；任务描述里的 `desc` 是给 UI 的 i18n key 加参数，不是文案原文。
 */
function queueCompositeStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  trackId: string,
): void {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  const source = track?.selectedCandidateId
    ? db
        .select({ filePath: videoCandidates.filePath })
        .from(videoCandidates)
        .where(
          and(
            eq(videoCandidates.projectId, task.projectId),
            eq(videoCandidates.trackId, trackId),
            eq(videoCandidates.id, track.selectedCandidateId),
            eq(videoCandidates.state, "succeeded"),
          ),
        )
        .get()
    : undefined;
  if (!track || !source?.filePath) throw new Error("promo_video_candidate_missing");
  const existing = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, task.projectId),
        eq(mediaCandidates.targetKind, "video_track"),
        eq(mediaCandidates.targetId, trackId),
        eq(mediaCandidates.mediaKind, "video_composite"),
        eq(mediaCandidates.state, "succeeded"),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .get();
  if (existing?.filePath) {
    queueDeliveryGateStage(db, taskCenter, task, metadata, trackId, existing.id);
    return;
  }
  const compositeMetadata = stageMetadata(
    {
      pipeline: "game_promo_clip",
      batchId: metadata.batchId,
      clipId: metadata.clipId,
      scriptEpisodeId: metadata.scriptEpisodeId,
      stage: "composite",
      trackId,
    },
    "phase2",
    "composite",
  );
  if (activePipelineTask(taskCenter, task.projectId, compositeMetadata)) return;
  const outputDirectory = join(storageRoot(db), "videos");
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  assertTaskEntrypoint("video_composite", "worker_internal");
  taskCenter.createOrReuseActive({
    projectId: task.projectId,
    type: "video_composite",
    relatedObject: { kind: "video_track", id: trackId },
    description: `Composite deliverable video for clip ${metadata.clipId}`,
    payload: {
      desc: { key: "promo_composite", params: { clip: metadata.clipId } },
      ...compositeMetadata,
      segments: [{ path: materializeForProvider(source.filePath), kind: "cg" }],
      overlays: [],
      outputPath: join(outputDirectory, `${newId("promo")}.mp4`),
      transitionPreset: "hard_cut",
    },
    maxRetries: 0,
  });
}

/** 按项目隔离读批次行；项目或批次对不上返回 undefined。 */
function batchRowFromId(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
): typeof promoBatchRuns.$inferSelect | undefined {
  return db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
}

/**
 * 交付门：把合成候选选为轨道当前结果，再排一次质量检查任务。
 *
 * E-05 起新式批次不在这里收口——质量走 production reconciler，本函数对它们直接返回；
 * 下面的门任务只服务旧式批次，checks 直接写全 pass，是历史遗留的占位证据（不是真实判定）。
 * 先 `selectMediaCandidate` 落选定，再建门任务；已有同阶段活动任务或已有成功门任务的片段都跳过。
 * `promoPurpose` 只允许三档，未知值一律按 `ua_creative`。
 */
function queueDeliveryGateStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  trackId: string,
  candidateId: string,
): void {
  // E-05：新式批次的质量保证走 production reconciler，不走本编排器这个占位的交付门。
  const batch = batchRowFromId(db, task.projectId, metadata.batchId);
  if (batch && isProductionRunBatch(batch)) return;

  selectMediaCandidate(db, { projectId: task.projectId, candidateId });
  const gateMetadata = stageMetadata(
    {
      pipeline: "game_promo_clip",
      batchId: metadata.batchId,
      clipId: metadata.clipId,
      scriptEpisodeId: metadata.scriptEpisodeId,
      stage: "delivery_gate",
      trackId,
    },
    "phase2",
    "delivery_gate",
  );
  if (activePipelineTask(taskCenter, task.projectId, gateMetadata)) return;
  const completed = taskCenter.list(task.projectId).some((candidate) => {
    const current = pipelineMetadata(candidate);
    return (
      candidate.state === "succeeded" &&
      candidate.type === "delivery_gate_check" &&
      current?.batchId === gateMetadata.batchId &&
      current.clipId === gateMetadata.clipId &&
      current.trackId === trackId
    );
  });
  if (completed) return;
  const project = db
    .select({ promoPurpose: projects.promoPurpose })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .get();
  assertTaskEntrypoint("delivery_gate_check", "worker_internal");
  taskCenter.createOrReuseActive({
    projectId: task.projectId,
    type: "delivery_gate_check",
    relatedObject: { kind: "video_track", id: trackId },
    description: `Check delivery quality for clip ${metadata.clipId}`,
    payload: {
      desc: { key: "promo_gate", params: { clip: metadata.clipId } },
      ...gateMetadata,
      candidateId,
      promoPurpose:
        project?.promoPurpose === "social_short" || project?.promoPurpose === "official_trailer"
          ? project.promoPurpose
          : "ua_creative",
      checks: DELIVERY_GATE_CHECK_IDS.map((id) => ({
        id,
        status: "pass" as const,
        evidenceFrames: [],
        generationSummary: { referenceCount: 1, styleFragmentPresent: true },
      })),
    },
    maxRetries: 0,
  });
}
/**
 * 重放已经成功的相 2 交接，用于修好原因后补齐中断的下游。
 *
 * 只挑本批次相 2 里 keyframe/track_prompt/video/composite 四类成功任务，按创建时间顺序逐个
 * 重新走一遍事件观察者；返回被重放的任务 id，方便调用方回报。相 1 与交付门不在重放范围：
 * 前者是文本生成、重放会改内容，后者收口终态由批次状态决定。
 */
export function replayPromoBatchHandoffs(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  batchId: string,
): string[] {
  const replayableStages = new Set<PipelineStage>([
    "keyframe",
    "track_prompt",
    "video",
    "composite",
  ]);
  const replayable = taskCenter
    .list(projectId, ["succeeded"])
    .filter((task) => {
      const metadata = pipelineMetadata(task);
      return (
        metadata?.batchId === batchId &&
        metadata.phase === "phase2" &&
        replayableStages.has(metadata.stage)
      );
    })
    .sort((left, right) => left.createdAt - right.createdAt);
  for (const task of replayable) {
    observePromoBatchTaskChange(db, taskCenter, { type: "updated", task });
  }
  return replayable.map((task) => task.id);
}
/**
 * 任务终态事件的唯一入口：成功往下推一个阶段，失败或取消就收口批次。
 *
 * 幂等：事件可能重复投递（重试、重放、观察者重入），每次先按当前行重新判定，不会重复建任务；
 * 推不动的阶段（缺 storyboardId/trackId）抛错，由下面的兜底把批次收成 `completed_with_failures`。
 * 取消语义：`failed` 与 `cancelled` 走同一条路径——把批次标成 `completed_with_failures`，已建任务
 * 不回滚（停止动作本身由 API 层取消活动任务）。
 * 兜底：交接抛错时先记录日志，再把批次收成失败终态；不然批次会永远停在「运行中」而没人推进。
 */
export function observePromoBatchTaskChange(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  event: TaskChangeEvent,
): void {
  const task = event.task;
  const metadata = pipelineMetadata(task);
  const isRecipe =
    task.type === "creative_document_generation" && payloadOf(task).target === "clip_plan";
  if (task.state === "failed" || task.state === "cancelled") {
    if (metadata || isRecipe) {
      const batchId =
        metadata?.batchId ?? text(payloadOf(task).batchId) ?? findLegacyBatch(db, task);
      if (batchId) {
        finalizePromoBatchRun(
          db,
          { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
          batchId,
          "completed_with_failures",
        );
      }
    }
    return;
  }
  if (task.state !== "succeeded") return;
  try {
    if (isRecipe) {
      startFromRecipe(db, taskCenter, task);
      return;
    }
    if (!metadata) return;
    switch (metadata.stage) {
      case "script":
        enqueueCreativeStage(
          db,
          taskCenter,
          task,
          stageMetadata({ ...metadata, stage: "shooting_plan" }, "phase1", "prompt"),
          "shooting_plan",
        );
        break;
      case "shooting_plan":
        enqueueCreativeStage(
          db,
          taskCenter,
          task,
          stageMetadata({ ...metadata, stage: "storyboard" }, "phase1", "prompt"),
          "storyboard_table",
        );
        break;
      case "storyboard":
        queueStoryboardStage(db, taskCenter, task, metadata);
        break;
      case "keyframe": {
        const storyboardId = metadata.storyboardId ?? task.relatedObject?.id;
        if (!storyboardId) throw new Error("promo_storyboard_missing");
        const tracks = db
          .select({ id: videoTracks.id })
          .from(videoTracks)
          .where(
            and(
              eq(videoTracks.projectId, task.projectId),
              eq(videoTracks.storyboardId, storyboardId),
            ),
          )
          .all();
        for (const track of tracks) enqueueTrackPrompt(db, taskCenter, task, metadata, track.id);
        break;
      }
      case "track_prompt":
        queueVideoStage(
          db,
          taskCenter,
          task,
          metadata,
          metadata.trackId ?? task.relatedObject?.id ?? "",
        );
        break;
      case "video":
        queueCompositeStage(
          db,
          taskCenter,
          task,
          metadata,
          metadata.trackId ?? task.relatedObject?.id ?? "",
        );
        break;
      case "composite": {
        const trackId = metadata.trackId ?? task.relatedObject?.id;
        if (!trackId) throw new Error("promo_video_track_missing");
        const candidate = db
          .select()
          .from(mediaCandidates)
          .where(
            and(
              eq(mediaCandidates.projectId, task.projectId),
              eq(mediaCandidates.targetKind, "video_track"),
              eq(mediaCandidates.targetId, trackId),
              eq(mediaCandidates.mediaKind, "video_composite"),
              eq(mediaCandidates.state, "succeeded"),
            ),
          )
          .orderBy(desc(mediaCandidates.createdAt))
          .get();
        if (!candidate?.filePath) throw new Error("promo_composite_missing");
        queueDeliveryGateStage(db, taskCenter, task, metadata, trackId, candidate.id);
        break;
      }
      case "delivery_gate": {
        // E-05：新式批次的质量检查走 production reconciler，不靠占位的 delivery_gate 任务收口批次。
        const batch = batchRowFromId(db, task.projectId, metadata.batchId);
        if (batch && isProductionRunBatch(batch)) break;

        const batchTasks = taskCenter
          .list(task.projectId)
          .filter((candidate) => payloadOf(candidate).batchId === metadata.batchId);
        const active = batchTasks.some(
          (candidate) => candidate.state === "pending" || candidate.state === "running",
        );
        const failed = batchTasks.some(
          (candidate) => candidate.state === "failed" || candidate.state === "cancelled",
        );
        const gates = batchTasks.filter(
          (candidate) =>
            candidate.type === "delivery_gate_check" && candidate.state === "succeeded",
        );
        if (!active && !failed && gates.length > 0) {
          finalizePromoBatchRun(
            db,
            {
              projectId: task.projectId,
              actor: "system",
              source: "task",
              operationId: newId("op"),
            },
            metadata.batchId,
            "completed",
          );
        }
        break;
      }
      case "recipe":
        break;
    }
  } catch (error) {
    console.error("[promo-batch] pipeline handoff failed:", error);
    const batchId = text(payloadOf(task).batchId) ?? findLegacyBatch(db, task);
    if (batchId) {
      finalizePromoBatchRun(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        batchId,
        "completed_with_failures",
      );
    }
  }
}
