import { type MarkArtLandDb, and, assets, eq, inArray } from "@markartland/db";
import { newId } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { updateAsset } from "./dataObjects/assetCommands";
import {
  transitionAssetGeneration,
  transitionImageFlowGeneration,
  transitionStoryboardAudio,
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";

/**
 * Reconcile the related object's state when a task ends in `failed`.
 *
 * Workers set their own target to `failed` inside their catch block, so in the
 * normal case this is a no-op (the transition helpers return `reused` when the
 * row is already in the target state). It exists for the failures that happen
 * BEFORE the worker reaches its first state transition — a missing
 * `relatedObject`, a row deleted between enqueue and dispatch, an empty prompt,
 * a provider that cannot be resolved. Those throw out of the worker's preflight,
 * so the task row goes `failed` while the asset / storyboard / track stays at
 * `queued` forever: the UI shows a permanently queued card with no error, and
 * nothing ever retries it.
 *
 * This mirrors {@link applyTaskCancellationEffects} and runs from the same
 * `onTaskChange` hook, so it is the single owner of "task ended, object state
 * did not follow".
 */
export function applyTaskFailureEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "failed") return;
  const id = task.relatedObject?.id;
  if (!id) return;
  const reason = task.failureReason ?? "Task failed before generation started";
  const context = {
    projectId: task.projectId,
    actor: "system" as const,
    source: "task" as const,
    operationId: newId("op"),
  };

  switch (task.type) {
    case "asset_image_generation":
      transitionAssetGeneration(db, context, { kind: "asset", id }, "fail", {
        errorReason: reason,
      });
      break;
    case "derived_asset_generation":
      transitionAssetGeneration(db, context, { kind: "derived_asset", id }, "fail", {
        errorReason: reason,
      });
      break;
    case "storyboard_image_generation":
      transitionStoryboardGeneration(db, context, id, "fail", { failureReason: reason });
      break;
    case "image_flow_generation":
      transitionImageFlowGeneration(db, context, id, "fail", { errorReason: reason });
      break;
    case "video_generation":
    case "video_prompt_generation":
      transitionTrackGeneration(db, context, id, "fail", { failureReason: reason });
      break;
    case "prompt_generation":
      // The prompt service targets several object kinds; only the video track
      // carries a generation state that a prompt failure must clear.
      if (task.relatedObject?.kind === "video_track") {
        transitionTrackGeneration(db, context, id, "fail", { failureReason: reason });
      }
      break;
    case "tts_generation":
      transitionStoryboardAudio(db, context, id, "fail", { audioError: reason });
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
        updateAsset(db, context, id, { voiceBindState: "failed" });
      }
      break;
    default:
      break;
  }
}
