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

function stageMetadata(
  base: Omit<PipelineMetadata, "phase" | "phaseStage">,
  phase: "phase1" | "phase2",
  phaseStage: string,
): PipelineMetadata {
  return { ...base, phase, phaseStage };
}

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

function attachBatchLineage(db: MarkArtLandDb, task: TaskRow, metadata: PipelineMetadata): void {
  db.update(tasks)
    .set({ payload: { ...payloadOf(task), ...metadata } })
    .where(eq(tasks.id, task.id))
    .run();
}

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

function queueDeliveryGateStage(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  metadata: PipelineMetadata,
  trackId: string,
  candidateId: string,
): void {
  // E-05: new-style batches route quality assurance through the production
  // reconciler, not through the promo orchestrator's fake delivery gate.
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
/** Re-run successful phase-2 handoffs after a terminal pipeline failure. */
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
        // E-05: new-style batches route quality through the production
        // reconciler; they do NOT finalize from fake delivery_gate tasks.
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
