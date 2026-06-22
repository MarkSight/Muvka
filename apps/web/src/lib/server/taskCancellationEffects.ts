import {
  type MarkArtLandDb,
  and,
  assets,
  derivedAssets,
  eq,
  imageFlows,
  inArray,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { isNotNull, isNull } from "drizzle-orm";

export function applyTaskCancellationEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "cancelled") return;
  const id = task.relatedObject?.id;
  if (!id) return;
  const timestamp = now();

  switch (task.type) {
    case "asset_image_generation":
      db.update(assets)
        .set({ generationState: "idle", errorReason: null, updatedAt: timestamp })
        .where(
          and(
            eq(assets.projectId, task.projectId),
            eq(assets.id, id),
            inArray(assets.generationState, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    case "derived_asset_generation":
      db.update(derivedAssets)
        .set({ generationState: "idle", errorReason: null })
        .where(
          and(
            eq(derivedAssets.projectId, task.projectId),
            eq(derivedAssets.id, id),
            inArray(derivedAssets.generationState, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    case "storyboard_image_generation":
      db.update(storyboards)
        .set({ generationState: "idle", failureReason: null, updatedAt: timestamp })
        .where(
          and(
            eq(storyboards.projectId, task.projectId),
            eq(storyboards.id, id),
            inArray(storyboards.generationState, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    case "image_flow_generation":
      db.update(imageFlows)
        .set({ state: "idle", errorReason: null })
        .where(
          and(
            eq(imageFlows.projectId, task.projectId),
            eq(imageFlows.id, id),
            inArray(imageFlows.state, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    case "video_prompt_generation":
    case "video_generation":
      db.update(videoTracks)
        .set({ state: "idle", failureReason: null, updatedAt: timestamp })
        .where(
          and(
            eq(videoTracks.projectId, task.projectId),
            eq(videoTracks.id, id),
            inArray(videoTracks.state, ["queued", "generating"]),
          ),
        )
        .run();
      db.update(videoCandidates)
        .set({
          state: "abandoned_pending",
          remoteState: "running",
          recoveryState: "pending",
          errorReason: "Local task was cancelled after the remote API accepted the video job.",
          recoverAfter: timestamp,
        })
        .where(
          and(
            eq(videoCandidates.projectId, task.projectId),
            eq(videoCandidates.trackId, id),
            eq(videoCandidates.state, "generating"),
            isNotNull(videoCandidates.remoteJobId),
          ),
        )
        .run();
      db.delete(videoCandidates)
        .where(
          and(
            eq(videoCandidates.projectId, task.projectId),
            eq(videoCandidates.trackId, id),
            eq(videoCandidates.state, "generating"),
            isNull(videoCandidates.remoteJobId),
          ),
        )
        .run();
      break;
    case "tts_generation":
      db.update(storyboards)
        .set({ audioState: "idle", audioError: null, updatedAt: timestamp })
        .where(
          and(
            eq(storyboards.projectId, task.projectId),
            eq(storyboards.id, id),
            inArray(storyboards.audioState, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    case "voice_binding":
      db.update(assets)
        .set({ voiceBindState: "idle", updatedAt: timestamp })
        .where(
          and(
            eq(assets.projectId, task.projectId),
            eq(assets.id, id),
            inArray(assets.voiceBindState, ["queued", "generating"]),
          ),
        )
        .run();
      break;
    default:
      break;
  }
}
