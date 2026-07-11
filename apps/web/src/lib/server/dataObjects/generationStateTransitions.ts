import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { now, projectChange } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

export type AssetGenerationAction =
  | "queue"
  | "retry"
  | "start"
  | "succeed"
  | "fail"
  | "cancel"
  | "interrupt";
type Target = { kind: "asset" | "derived_asset"; id: string };

const rule: Record<AssetGenerationAction, { from: string[]; to: string }> = {
  queue: { from: ["idle", "failed", "succeeded"], to: "queued" },
  retry: { from: ["failed", "idle"], to: "queued" },
  start: { from: ["queued"], to: "generating" },
  succeed: { from: ["generating"], to: "succeeded" },
  fail: { from: ["generating"], to: "failed" },
  cancel: { from: ["queued", "generating"], to: "idle" },
  interrupt: { from: ["queued", "generating"], to: "idle" },
};

export function transitionAssetGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  target: Target,
  action: AssetGenerationAction,
  payload: { errorReason?: string | null; generatedImagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const table = target.kind === "asset" ? assets : derivedAssets;
  const current = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, target.id)))
    .get();
  if (!current) return domainFailure("not_found", "Generation target not found");
  const transition = rule[action];
  if (current.generationState === transition.to)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.generationState)) {
    return domainFailure("invalid_transition", `${current.generationState} cannot ${action}`, {
      details: { currentState: current.generationState, action },
    });
  }
  const values = {
    generationState: transition.to,
    ...(payload.errorReason !== undefined
      ? { errorReason: payload.errorReason }
      : action === "succeed"
        ? { errorReason: null }
        : {}),
    ...(payload.generatedImagePath !== undefined
      ? { generatedImagePath: payload.generatedImagePath }
      : {}),
    ...(target.kind === "asset" ? { updatedAt: now() } : {}),
  };
  const updated = db
    .update(table)
    .set(values)
    .where(
      and(
        eq(table.projectId, projectId),
        eq(table.id, target.id),
        eq(table.generationState, current.generationState),
      ),
    )
    .run();
  if (updated.changes === 0)
    return domainFailure("invalid_transition", "Generation state changed concurrently", {
      retryable: true,
    });
  const value = db.select().from(table).where(eq(table.id, target.id)).get();
  if (!value)
    return domainFailure("operation_failed", "Generation target disappeared after transition");
  return domainSuccess(value, [
    projectChange(target.kind === "asset" ? "assets" : "derived_assets", {
      projectId,
      objectId: target.id,
    }),
  ]);
}

export type MediaGenerationAction =
  | "queue"
  | "retry"
  | "start"
  | "succeed"
  | "fail"
  | "cancel"
  | "interrupt"
  | "recover";
const mediaRule: Record<MediaGenerationAction, { from: string[]; to: string }> = {
  queue: { from: ["idle", "failed", "succeeded"], to: "queued" },
  retry: { from: ["failed", "idle"], to: "queued" },
  start: { from: ["idle", "queued"], to: "generating" },
  succeed: { from: ["generating"], to: "succeeded" },
  fail: { from: ["queued", "generating"], to: "failed" },
  cancel: { from: ["queued", "generating"], to: "idle" },
  interrupt: { from: ["queued", "generating"], to: "idle" },
  recover: { from: ["idle", "failed", "generating"], to: "succeeded" },
};

export function transitionStoryboardGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { failureReason?: string | null; imagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Storyboard not found");
  const transition = mediaRule[action];
  if (current.generationState === transition.to)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.generationState))
    return domainFailure("invalid_transition", `${current.generationState} cannot ${action}`);
  const values = {
    generationState: transition.to,
    ...(payload.failureReason !== undefined
      ? { failureReason: payload.failureReason }
      : action === "succeed" || action === "recover"
        ? { failureReason: null }
        : {}),
    ...(payload.imagePath !== undefined
      ? { imagePath: payload.imagePath, needsImageGeneration: false }
      : {}),
    updatedAt: now(),
  };
  const result = db
    .update(storyboards)
    .set(values)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        eq(storyboards.id, id),
        eq(storyboards.generationState, current.generationState),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Storyboard state changed concurrently", {
      retryable: true,
    });
  const value = db.select().from(storyboards).where(eq(storyboards.id, id)).get();
  if (!value) return domainFailure("operation_failed", "Storyboard disappeared after transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}

export function transitionTrackGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { failureReason?: string | null; selectedCandidateId?: string | null } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Video track not found");
  const transition = mediaRule[action];
  if (current.state === transition.to && payload.selectedCandidateId === undefined)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.state) && current.state !== transition.to)
    return domainFailure("invalid_transition", `${current.state} cannot ${action}`);
  const values = {
    state: transition.to,
    ...(payload.failureReason !== undefined
      ? { failureReason: payload.failureReason }
      : action === "succeed" || action === "recover"
        ? { failureReason: null }
        : {}),
    ...(payload.selectedCandidateId !== undefined
      ? { selectedCandidateId: payload.selectedCandidateId }
      : {}),
    updatedAt: now(),
  };
  const result = db
    .update(videoTracks)
    .set(values)
    .where(
      and(
        eq(videoTracks.projectId, projectId),
        eq(videoTracks.id, id),
        eq(videoTracks.state, current.state),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Video track state changed concurrently", {
      retryable: true,
    });
  const value = db.select().from(videoTracks).where(eq(videoTracks.id, id)).get();
  if (!value) return domainFailure("operation_failed", "Video track disappeared after transition");
  return domainSuccess(value, [projectChange("video_tracks", { projectId, objectId: id })]);
}

export function transitionStoryboardAudio(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { audioError?: string | null; audioPath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Storyboard not found");
  const transition = mediaRule[action];
  if (current.audioState === transition.to) return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.audioState))
    return domainFailure("invalid_transition", `${current.audioState} cannot ${action}`);
  const values = {
    audioState: transition.to,
    ...(payload.audioError !== undefined
      ? { audioError: payload.audioError }
      : action === "succeed" || action === "recover"
        ? { audioError: null }
        : {}),
    ...(payload.audioPath !== undefined ? { audioPath: payload.audioPath } : {}),
    updatedAt: now(),
  };
  const result = db
    .update(storyboards)
    .set(values)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        eq(storyboards.id, id),
        eq(storyboards.audioState, current.audioState),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Storyboard audio state changed concurrently", {
      retryable: true,
    });
  const value = db.select().from(storyboards).where(eq(storyboards.id, id)).get();
  if (!value)
    return domainFailure("operation_failed", "Storyboard disappeared after audio transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}
