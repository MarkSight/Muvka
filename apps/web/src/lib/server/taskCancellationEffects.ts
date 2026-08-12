import {
  type MarkArtLandDb,
  and,
  assets,
  derivedAssets,
  eq,
  imageFlows,
  inArray,
  videoCandidates,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { updateAsset } from "./dataObjects/assetCommands";
import {
  transitionAssetGeneration,
  transitionImageFlowGeneration,
  transitionStoryboardAudio,
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";
import { updateChapter } from "./dataObjects/narrativeCommands";
import { discardVideoCandidate, markVideoRemoteAwaitingRecovery } from "./videoRemoteRecovery";

export function applyTaskCancellationEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "cancelled") return;
  const id = task.relatedObject?.id;
  if (!id) return;
  const timestamp = now();

  switch (task.type) {
    case "asset_image_generation":
      transitionAssetGeneration(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        { kind: "asset", id },
        "cancel",
      );
      break;
    case "derived_asset_generation":
      transitionAssetGeneration(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        { kind: "derived_asset", id },
        "cancel",
      );
      break;
    case "storyboard_image_generation":
      transitionStoryboardGeneration(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        "cancel",
      );
      break;
    case "image_flow_generation":
      transitionImageFlowGeneration(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        "cancel",
      );
      break;
    case "video_prompt_generation":
    case "video_generation":
      transitionTrackGeneration(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        "cancel",
      );
      for (const candidate of db
        .select()
        .from(videoCandidates)
        .where(
          and(
            eq(videoCandidates.projectId, task.projectId),
            eq(videoCandidates.trackId, id),
            eq(videoCandidates.state, "generating"),
          ),
        )
        .all()) {
        if (candidate.remoteJobId)
          markVideoRemoteAwaitingRecovery(db, {
            candidateId: candidate.id,
            state: "abandoned_pending",
            reason: "Local task was cancelled after the remote API accepted the video job.",
            timestamp,
          });
        else discardVideoCandidate(db, candidate.id);
      }
      break;
    case "tts_generation":
      transitionStoryboardAudio(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        "cancel",
      );
      break;
    case "voice_binding":
      if (
        db
          .select({ state: assets.voiceBindState })
          .from(assets)
          .where(
            and(
              eq(assets.projectId, task.projectId),
              eq(assets.id, id),
              inArray(assets.voiceBindState, ["queued", "generating"]),
            ),
          )
          .get()
      ) {
        updateAsset(
          db,
          { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
          id,
          { voiceBindState: "idle" },
        );
      }
      break;
    case "chapter_writing":
      updateChapter(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        { writeState: "failed", writeError: "Chapter writing was cancelled before completion." },
      );
      break;
    case "chapter_event_extraction":
      updateChapter(
        db,
        { projectId: task.projectId, actor: "system", source: "task", operationId: newId("op") },
        id,
        {
          eventState: "failed",
          eventError: "Chapter event extraction was cancelled before completion.",
        },
      );
      break;
    default:
      break;
  }
}
