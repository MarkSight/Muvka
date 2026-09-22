import {
  type MarkArtLandDb,
  and,
  assets,
  eq,
  generationAttempts,
  inArray,
  videoCandidates,
} from "@markartland/db";
import { type TaskType, TaskType as TaskTypeSchema, newId, now } from "@markartland/shared";
import { ACTIVE_GENERATION_STATES } from "@markartland/shared/enums";
import type { TaskRow } from "@markartland/tasks";
import { updateAsset } from "./dataObjects/assetCommands";
import {
  transitionAssetGeneration,
  transitionImageFlowGeneration,
  transitionStoryboardAudio,
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";
import { transitionGenerationAttempt } from "./dataObjects/mediaVersionCommands";
import { updateChapter } from "./dataObjects/narrativeCommands";
import { discardVideoCandidate, markVideoRemoteAwaitingRecovery } from "./videoRemoteRecovery";

export type TaskTerminalEffect =
  | "none"
  | "asset_fail"
  | "asset_cancel"
  | "derived_asset_fail"
  | "derived_asset_cancel"
  | "storyboard_fail"
  | "storyboard_cancel"
  | "image_flow_fail"
  | "image_flow_cancel"
  | "prompt_target_fail"
  | "track_fail"
  | "video_cancel"
  | "audio_fail"
  | "audio_cancel"
  | "voice_fail"
  | "voice_cancel"
  | "chapter_write_cancel"
  | "chapter_event_cancel"
  | "creation_cancel";

export interface TaskTerminalEffectPolicy {
  failed: TaskTerminalEffect;
  cancelled: TaskTerminalEffect;
}

const NO_TERMINAL_EFFECTS = { failed: "none", cancelled: "none" } as const;

/**
 * Exhaustive owner for the related-object effects of both task terminal states.
 * Adding a TaskType without deciding both outcomes is a compile-time error.
 */
export const TASK_TERMINAL_EFFECT_POLICIES = {
  creative_document_generation: NO_TERMINAL_EFFECTS,
  story_bible_generation: NO_TERMINAL_EFFECTS,
  chapter_outline_generation: NO_TERMINAL_EFFECTS,
  chapter_writing: { failed: "none", cancelled: "chapter_write_cancel" },
  chapter_event_extraction: { failed: "none", cancelled: "chapter_event_cancel" },
  asset_extraction: NO_TERMINAL_EFFECTS,
  asset_feature_extraction: NO_TERMINAL_EFFECTS,
  prompt_generation: { failed: "prompt_target_fail", cancelled: "none" },
  asset_image_generation: { failed: "asset_fail", cancelled: "asset_cancel" },
  derived_asset_generation: { failed: "derived_asset_fail", cancelled: "derived_asset_cancel" },
  storyboard_image_generation: { failed: "storyboard_fail", cancelled: "storyboard_cancel" },
  image_flow_generation: { failed: "image_flow_fail", cancelled: "image_flow_cancel" },
  video_prompt_generation: { failed: "track_fail", cancelled: "video_cancel" },
  video_generation: { failed: "track_fail", cancelled: "video_cancel" },
  // Queued cancellations never enter the worker; both paths share the same
  // idempotent attempt owner, which also preserves already-ready outputs.
  creation_generation: { failed: "none", cancelled: "creation_cancel" },
  // Disabled at every entrypoint until the reconciler/dispatch worker exists
  // (see taskCapabilities.ts) — no row of this type can exist yet.
  native_av_generation: NO_TERMINAL_EFFECTS,
  video_lipsync: NO_TERMINAL_EFFECTS,
  video_composite: NO_TERMINAL_EFFECTS,
  delivery_gate_check: NO_TERMINAL_EFFECTS,
  voice_binding: { failed: "voice_fail", cancelled: "voice_cancel" },
  tts_generation: { failed: "audio_fail", cancelled: "audio_cancel" },
  export: NO_TERMINAL_EFFECTS,
  lesson_plan_generation: NO_TERMINAL_EFFECTS,
  slide_generation: NO_TERMINAL_EFFECTS,
  avatar_generation: NO_TERMINAL_EFFECTS,
  concept_generation: NO_TERMINAL_EFFECTS,
  variant_generation: NO_TERMINAL_EFFECTS,
  level_generation: NO_TERMINAL_EFFECTS,
  gameplay_capture: NO_TERMINAL_EFFECTS,
  branch_design_generation: NO_TERMINAL_EFFECTS,
  branch_assembly: NO_TERMINAL_EFFECTS,
  production_operation: NO_TERMINAL_EFFECTS,
} as const satisfies Record<TaskType, TaskTerminalEffectPolicy>;

/** Apply the one declared related-object effect for a failed or cancelled task. */
export function applyTaskTerminalEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "failed" && task.state !== "cancelled") return;
  const id = task.relatedObject?.id;
  if (!id) return;
  const taskType = TaskTypeSchema.safeParse(task.type);
  if (!taskType.success) return;

  const effect: TaskTerminalEffect = TASK_TERMINAL_EFFECT_POLICIES[taskType.data][task.state];
  if (effect === "none") return;

  const context = {
    projectId: task.projectId,
    actor: "system" as const,
    source: "task" as const,
    operationId: newId("op"),
  };
  const failureReason = task.failureReason ?? "Task failed before generation started";

  switch (effect) {
    case "creation_cancel": {
      const attemptId = task.payload?.attemptId;
      if (task.relatedObject?.kind !== "generation_request" || typeof attemptId !== "string")
        return;
      const attempt = db
        .select({ id: generationAttempts.id })
        .from(generationAttempts)
        .where(and(eq(generationAttempts.id, attemptId), eq(generationAttempts.requestId, id)))
        .get();
      if (attempt) transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
      return;
    }
    case "asset_fail":
      transitionAssetGeneration(db, context, { kind: "asset", id }, "fail", {
        errorReason: failureReason,
      });
      return;
    case "asset_cancel":
      transitionAssetGeneration(db, context, { kind: "asset", id }, "cancel");
      return;
    case "derived_asset_fail":
      transitionAssetGeneration(db, context, { kind: "derived_asset", id }, "fail", {
        errorReason: failureReason,
      });
      return;
    case "derived_asset_cancel":
      transitionAssetGeneration(db, context, { kind: "derived_asset", id }, "cancel");
      return;
    case "storyboard_fail":
      transitionStoryboardGeneration(db, context, id, "fail", { failureReason });
      return;
    case "storyboard_cancel":
      transitionStoryboardGeneration(db, context, id, "cancel");
      return;
    case "image_flow_fail":
      transitionImageFlowGeneration(db, context, id, "fail", { errorReason: failureReason });
      return;
    case "image_flow_cancel":
      transitionImageFlowGeneration(db, context, id, "cancel");
      return;
    case "prompt_target_fail":
      if (task.relatedObject?.kind === "video_track") {
        transitionTrackGeneration(db, context, id, "fail", { failureReason });
      }
      return;
    case "track_fail":
      transitionTrackGeneration(db, context, id, "fail", { failureReason });
      return;
    case "video_cancel":
      transitionTrackGeneration(db, context, id, "cancel");
      cleanupCancelledVideoCandidates(db, task.projectId, id);
      return;
    case "audio_fail":
      transitionStoryboardAudio(db, context, id, "fail", { audioError: failureReason });
      return;
    case "audio_cancel":
      transitionStoryboardAudio(db, context, id, "cancel");
      return;
    case "voice_fail":
      updateActiveVoiceBinding(db, task.projectId, id, context, "failed");
      return;
    case "voice_cancel":
      updateActiveVoiceBinding(db, task.projectId, id, context, "idle");
      return;
    case "chapter_write_cancel":
      updateChapter(db, context, id, {
        writeState: "failed",
        writeError: "Chapter writing was cancelled before completion.",
      });
      return;
    case "chapter_event_cancel":
      updateChapter(db, context, id, {
        eventState: "failed",
        eventError: "Chapter event extraction was cancelled before completion.",
      });
      return;
    default:
      assertNever(effect);
  }
}

function cleanupCancelledVideoCandidates(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
): void {
  const timestamp = now();
  const candidates = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.state, "generating"),
      ),
    )
    .all();
  for (const candidate of candidates) {
    if (candidate.remoteJobId) {
      markVideoRemoteAwaitingRecovery(db, {
        candidateId: candidate.id,
        state: "abandoned_pending",
        reason: "Local task was cancelled after the remote API accepted the video job.",
        timestamp,
      });
    } else {
      discardVideoCandidate(db, candidate.id);
    }
  }
}

function updateActiveVoiceBinding(
  db: MarkArtLandDb,
  projectId: string,
  assetId: string,
  context: Parameters<typeof updateAsset>[1],
  state: "failed" | "idle",
): void {
  const active = db
    .select({ state: assets.voiceBindState })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, assetId),
        inArray(assets.voiceBindState, [...ACTIVE_GENERATION_STATES]),
      ),
    )
    .get();
  if (active) updateAsset(db, context, assetId, { voiceBindState: state });
}

function assertNever(value: never): never {
  throw new Error(`Unhandled task terminal effect: ${String(value)}`);
}
