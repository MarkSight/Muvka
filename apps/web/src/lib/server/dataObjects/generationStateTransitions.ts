import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  type GenerationMode,
  type GenerationSnapshot,
  type MaterialSemanticRole,
  type SnapshotContinuity,
  computeSnapshotCanonicalHash,
  now,
  projectChange,
  withAssetProvenance,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type GenerationDb = Pick<MarkArtLandDb, "select" | "update">;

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
  // `queued` is a legal source, exactly as in `mediaRule` below: a worker can
  // fail before it ever reaches `start` (no related object, row deleted, empty
  // prompt, provider unresolvable). Without this the row would be stranded at
  // `queued` forever while the task shows failed — the card renders as "queued"
  // with no error the user can act on.
  fail: { from: ["queued", "generating"], to: "failed" },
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
    ...(target.kind === "asset" && action === "succeed"
      ? {
          structured: withAssetProvenance(
            (current as typeof assets.$inferSelect).structured,
            "synthesized",
          ),
        }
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
  const value = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, target.id)))
    .get();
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
  | "recover"
  | "block";
const mediaRule: Record<MediaGenerationAction, { from: string[]; to: string }> = {
  queue: { from: ["idle", "failed", "succeeded"], to: "queued" },
  retry: { from: ["failed", "idle"], to: "queued" },
  start: { from: ["idle", "queued"], to: "generating" },
  succeed: { from: ["generating"], to: "succeeded" },
  fail: { from: ["queued", "generating"], to: "failed" },
  cancel: { from: ["queued", "generating"], to: "idle" },
  interrupt: { from: ["queued", "generating"], to: "idle" },
  // A successful selected candidate is an explicit recovery signal even when
  // a previous remote attempt left the track blocked or expired.
  recover: { from: ["idle", "failed", "blocked", "expired", "generating"], to: "succeeded" },
  // Remote provider accepted the job but did not return a jobId (unknown
  // receipt). The track is blocked — no polling possible, no blind retry.
  block: { from: ["generating"], to: "blocked" },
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
  const value = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Storyboard disappeared after transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}

export function transitionTrackGeneration(
  db: GenerationDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: {
    failureReason?: string | null;
    selectedCandidateId?: string | null;
    /** Frozen GenerationSnapshot JSON, captured before remote submission. */
    generationSnapshotRef?: string | null;
    /** Remote job id saved immediately on submit, used for polling. */
    remoteJobId?: string | null;
  } = {},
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
    // Cancel/interrupt must not overwrite an existing manual selection;
    // only set selectedCandidateId when explicitly provided.
    ...(payload.selectedCandidateId !== undefined
      ? { selectedCandidateId: payload.selectedCandidateId }
      : {}),
    ...(payload.generationSnapshotRef !== undefined
      ? { generationSnapshotRef: payload.generationSnapshotRef }
      : {}),
    ...(payload.remoteJobId !== undefined ? { remoteJobId: payload.remoteJobId } : {}),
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
  const value = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Video track disappeared after transition");
  return domainSuccess(value, [projectChange("video_tracks", { projectId, objectId: id })]);
}

/**
 * Image flows use the media rule too. Before this existed the worker and the
 * cancellation handler wrote `image_flows.state` with bare `db.update()` calls
 * that had no from-state validation, no optimistic concurrency guard and (in the
 * worker) no projectId in the WHERE clause — the only one of the four image
 * targets not owned by this module.
 */
export function transitionImageFlowGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { errorReason?: string | null; resultImagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(imageFlows)
    .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Image flow not found");
  const transition = mediaRule[action];
  if (current.state === transition.to) return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.state))
    return domainFailure("invalid_transition", `${current.state} cannot ${action}`);
  const values = {
    state: transition.to,
    ...(payload.errorReason !== undefined
      ? { errorReason: payload.errorReason }
      : action === "succeed" || action === "recover"
        ? { errorReason: null }
        : {}),
    ...(payload.resultImagePath !== undefined ? { resultImagePath: payload.resultImagePath } : {}),
  };
  const result = db
    .update(imageFlows)
    .set(values)
    .where(
      and(
        eq(imageFlows.projectId, projectId),
        eq(imageFlows.id, id),
        eq(imageFlows.state, current.state),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Image flow state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(imageFlows)
    .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Image flow disappeared after transition");
  return domainSuccess(value, []);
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
  const value = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!value)
    return domainFailure("operation_failed", "Storyboard disappeared after audio transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}

// ---------------------------------------------------------------------------
// Snapshot freezing — capture generation params at submission time so that
// remote recovery reads the same frozen context rather than re-reading
// current track parameters (which may have changed).
// ---------------------------------------------------------------------------

export interface FreezeTrackSnapshotInput {
  snapshotId: string;
  mode: GenerationMode;
  planId: string;
  planRevision: number;
  groupId: string;
  profileId: string;
  profileVersion: number;
  adapter: string;
  skillRef?: string;
  workflowHash?: string;
  track: {
    prompt: string;
    negativePrompt?: string;
    durationSec: number;
    model: string | null;
    resolution: string | null;
    aspectRatio: string | null;
    seed?: string | null;
    generateAudio: boolean;
    references: Array<{
      materialId: string;
      contentHash: string;
      semanticRole: MaterialSemanticRole;
      providerRole?: string;
      subjectIds?: string[];
      order: number;
    }>;
  };
  /** D-009 coverage proof, when the caller has a planner decision. */
  continuity?: SnapshotContinuity;
}

/**
 * Build a frozen GenerationSnapshot JSON string from the input params.
 * This snapshot is captured *before* remote submission and stored as
 * `generationSnapshotRef` on the candidate (and track), so recovery can
 * re-construct the original submission context without consulting the
 * current (possibly changed) track row.
 *
 * Absent optional fields are OMITTED rather than written as `undefined`.
 * `canonicalSnapshotJson` renders an own key whose value is `undefined` as the
 * literal `undefined` (so it enters the hash), while `JSON.stringify` drops
 * that same key from the stored body — a snapshot written that way could never
 * match the hash of its own serialized body and `verifyFrozenVideoSnapshot`
 * reported `snapshot_unverifiable` for every request that had no negative
 * prompt or no compiled provider role (D-013: "retry the same fingerprint
 * recovers"). The canonical projection and the serialized body must agree; the
 * hash comparison itself stays exactly as strict as it was.
 */
export function freezeTrackGenerationSnapshot(input: FreezeTrackSnapshotInput): string {
  const snapshot: GenerationSnapshot = {
    snapshotId: input.snapshotId,
    mode: input.mode,
    planRef: { planId: input.planId, revision: input.planRevision },
    groupId: input.groupId,
    profileRef: { profileId: input.profileId, profileVersion: input.profileVersion },
    adapter: input.adapter,
    ...(input.skillRef ? { skillRef: input.skillRef } : {}),
    ...(input.workflowHash ? { workflowHash: input.workflowHash } : {}),
    prompt: {
      stage: "creative_instruction",
      final: input.track.prompt,
      ...(input.track.negativePrompt ? { negative: input.track.negativePrompt } : {}),
    },
    parameters: {
      targetDurationMs: Math.round(input.track.durationSec * 1000),
      providerDurationSec: Math.round(input.track.durationSec),
      resolution: input.track.resolution ?? null,
      aspectRatio: input.track.aspectRatio ?? null,
      seed: input.track.seed ?? null,
      generateAudio: input.track.generateAudio,
      frameCount: null,
    },
    references: input.track.references.map((ref) => ({
      materialId: ref.materialId,
      contentHash: ref.contentHash,
      semanticRole: ref.semanticRole,
      ...(ref.providerRole ? { providerRole: ref.providerRole } : {}),
      ...(ref.subjectIds ? { subjectIds: [...ref.subjectIds].sort() } : {}),
      order: ref.order,
    })),
    ...(input.continuity ? { continuity: input.continuity } : {}),
    canonicalHash: "",
  };
  snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
  return JSON.stringify(snapshot);
}
