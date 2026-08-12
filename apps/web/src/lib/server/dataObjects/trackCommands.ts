import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  scriptEpisodes,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, asc, eq } from "drizzle-orm";
import { deleteVideoTrackRows, hasPatchChanges } from "../mediaMutations";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "../episodeRevisionSnapshot";
import {
  type DomainFailure,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

type RelationDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;
type TransactionalRelationDb = RelationDb & {
  transaction<T>(callback: (tx: RelationDb) => T): T;
};
type Reference = { sourceKind: string; sourceId: string; role?: string };
class RelationMutationAbort extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

export function createTrack(
  db: RelationDb,
  context: OperationContext,
  input: Partial<typeof videoTracks.$inferInsert> & { order: number },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (
    input.scriptEpisodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
      )
      .get()
  )
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (
    input.storyboardId &&
    !db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, input.storyboardId)))
      .get()
  )
    return domainFailure("invalid_relation", "Storyboard does not belong to project");
  if (
    input.audioAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id), eq(assets.type, "audio")))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Audio asset does not belong to project");
  if (
    input.referenceAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Reference asset does not belong to project");
  const row = {
    id: input.id ?? newId("trk"),
    projectId,
    scriptEpisodeId: input.scriptEpisodeId ?? null,
    order: input.order,
    storyboardId: input.storyboardId ?? null,
    prompt: input.prompt ?? "",
    referenceAssetIds: input.referenceAssetIds ?? [],
    storyboardImagePath: input.storyboardImagePath ?? null,
    lastFrameImagePath: input.lastFrameImagePath ?? null,
    durationSec: input.durationSec ?? 5,
    model: input.model ?? null,
    selectedCandidateId: input.selectedCandidateId ?? null,
    state: input.state ?? "idle",
    failureReason: input.failureReason ?? null,
    audioAssetIds: input.audioAssetIds ?? [],
    createdAt: input.createdAt ?? now(),
    updatedAt: input.updatedAt ?? now(),
  };
  db.insert(videoTracks).values(row).run();
  return domainSuccess(row, [projectChange("video_tracks", { projectId, objectId: row.id })]);
}

export function updateTrack(
  db: RelationDb,
  context: OperationContext,
  id: string,
  patch: Partial<typeof videoTracks.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Video track not found");
  if (patch.selectedCandidateId) {
    const candidate = db
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          eq(videoCandidates.trackId, id),
          eq(videoCandidates.id, patch.selectedCandidateId),
        ),
      )
      .get();
    if (!candidate) return domainFailure("invalid_relation", "Candidate does not belong to track");
  }
  const { id: _id, projectId: _project, createdAt: _created, ...values } = patch;
  if (!hasPatchChanges(current, values)) return domainSuccess(current, [], { reused: true });
  db.update(videoTracks)
    .set({ ...values, updatedAt: now() })
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .run();
  const value = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Video track disappeared after update");
  return domainSuccess(value, [projectChange("video_tracks", { projectId, objectId: id })]);
}

function validateStoryboards(db: RelationDb, projectId: string, ids: string[]) {
  for (const id of ids)
    if (
      !db
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
        .get()
    )
      return false;
  return true;
}

export function replaceTrackStoryboards(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  storyboardIds: string[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const unique = [...new Set(storyboardIds)];
  try {
    return withRelationTransaction(db, (tx) => {
      const track = tx
        .select()
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .get();
      if (!track) return domainFailure("not_found", "Video track not found");
      if (!validateStoryboards(tx, projectId, unique))
        return domainFailure("invalid_relation", "Storyboard does not belong to project");
      const current = tx
        .select({ storyboardId: videoTrackStoryboards.storyboardId })
        .from(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
        .orderBy(asc(videoTrackStoryboards.order))
        .all()
        .map((row) => row.storyboardId);
      if (sameJson(current, unique) && track.storyboardId === (unique[0] ?? null)) {
        if (track.scriptEpisodeId) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            track.scriptEpisodeId,
            context.expectedVersion,
          );
          if (!checked.ok) return checked;
        }
        return domainSuccess(
          { count: unique.length, storyboardIds: unique },
          [],
          { reused: true },
        );
      }
      if (track.scriptEpisodeId) {
        const revision = snapshotEpisodeBeforeMutation(tx, projectId, track.scriptEpisodeId, {
          reason: "bulk_edit",
          expectedVersion: context.expectedVersion,
        });
        if (!revision.ok) return revision;
      }
      tx.delete(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
        .run();
      for (const [order, storyboardId] of unique.entries())
        tx.insert(videoTrackStoryboards)
          .values({ id: newId("vts"), projectId, videoTrackId, storyboardId, order })
          .run();
      const update = tx
        .update(videoTracks)
        .set({ storyboardId: unique[0] ?? null, updatedAt: now() })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .run();
      if (update.changes !== 1)
        throw new RelationMutationAbort(
          domainFailure("operation_failed", "Video track disappeared"),
        );
      return domainSuccess({ count: unique.length, storyboardIds: unique }, [
        projectChange("video_tracks", { projectId, objectId: videoTrackId }),
      ]);
    });
  } catch (error) {
    if (error instanceof RelationMutationAbort) return error.failure;
    throw error;
  }
}

function validReference(db: RelationDb, projectId: string, ref: Reference) {
  if (ref.sourceKind === "asset" || ref.sourceKind === "audio")
    return Boolean(
      db
        .select({ id: assets.id, type: assets.type })
        .from(assets)
        .where(
          and(
            eq(assets.projectId, projectId),
            eq(assets.id, ref.sourceId),
            ...(ref.sourceKind === "audio" ? [eq(assets.type, "audio")] : []),
          ),
        )
        .get(),
    );
  if (ref.sourceKind === "derived_asset")
    return Boolean(
      db
        .select({ id: derivedAssets.id })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, ref.sourceId)))
        .get(),
    );
  if (ref.sourceKind === "storyboard_image")
    return Boolean(
      db
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, ref.sourceId)))
        .get(),
    );
  return false;
}

export function replaceTrackReferences(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  refs: Reference[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const unique = refs.filter(
    (ref, index) =>
      refs.findIndex(
        (candidate) =>
          candidate.sourceKind === ref.sourceKind &&
          candidate.sourceId === ref.sourceId &&
          (candidate.role ?? "reference_image") === (ref.role ?? "reference_image"),
      ) === index,
  );
  const normalized = unique.map((ref) => ({
    sourceKind: ref.sourceKind,
    sourceId: ref.sourceId,
    role: ref.role ?? "reference_image",
  }));
  try {
    return withRelationTransaction(db, (tx) => {
      const track = tx
        .select()
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .get();
      if (!track) return domainFailure("not_found", "Video track not found");
      if (unique.some((ref) => !validReference(tx, projectId, ref)))
        return domainFailure("invalid_relation", "Track reference does not belong to project");
      const current = tx
        .select({
          sourceKind: videoTrackReferences.sourceKind,
          sourceId: videoTrackReferences.sourceId,
          role: videoTrackReferences.role,
        })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
        .orderBy(asc(videoTrackReferences.order))
        .all();
      const referenceAssetIds = normalized
        .filter((ref) => ref.sourceKind === "asset" || ref.sourceKind === "derived_asset")
        .map((ref) => ref.sourceId);
      const audioAssetIds = normalized
        .filter((ref) => ref.sourceKind === "audio")
        .map((ref) => ref.sourceId);
      if (
        sameJson(current, normalized) &&
        sameJson(track.referenceAssetIds, referenceAssetIds) &&
        sameJson(track.audioAssetIds, audioAssetIds)
      ) {
        if (track.scriptEpisodeId) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            track.scriptEpisodeId,
            context.expectedVersion,
          );
          if (!checked.ok) return checked;
        }
        return domainSuccess({ count: unique.length, refs: unique }, [], { reused: true });
      }
      if (track.scriptEpisodeId) {
        const revision = snapshotEpisodeBeforeMutation(tx, projectId, track.scriptEpisodeId, {
          reason: "bulk_edit",
          expectedVersion: context.expectedVersion,
        });
        if (!revision.ok) return revision;
      }
      tx.delete(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
        .run();
      for (const [order, ref] of normalized.entries())
        tx.insert(videoTrackReferences)
          .values({ id: newId("vtr"), projectId, videoTrackId, ...ref, order })
          .run();
      const update = tx
        .update(videoTracks)
        .set({ referenceAssetIds, audioAssetIds, updatedAt: now() })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .run();
      if (update.changes !== 1)
        throw new RelationMutationAbort(
          domainFailure("operation_failed", "Video track disappeared"),
        );
      return domainSuccess({ count: unique.length, refs: unique }, [
        projectChange("video_tracks", { projectId, objectId: videoTrackId }),
      ]);
    });
  } catch (error) {
    if (error instanceof RelationMutationAbort) return error.failure;
    throw error;
  }
}

function withRelationTransaction<T>(db: RelationDb, callback: (tx: RelationDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalRelationDb).transaction(callback);
  }
  // Canvas node creation already runs inside a transaction. A nested SQLite
  // transaction is not supported, so reuse the ambient transaction object.
  return callback(db);
}

export function deleteTracks(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteVideoTrackRows(db, projectId, ids, taskCenter) }, [
    projectChange("video_tracks", { projectId }),
  ]);
}

export interface RestorableTrackRow {
  id: string;
  order: number;
  storyboardId: string | null;
  prompt: string;
  referenceAssetIds: string[];
  durationSec: number;
  model: string | null;
  aspectRatio: string | null;
  resolution: string | null;
  audioAssetIds: string[];
}

export interface RestorableTrackStoryboardRow {
  id: string;
  videoTrackId: string;
  storyboardId: string;
  order: number;
}

export interface RestorableTrackReferenceRow {
  id: string;
  videoTrackId: string;
  sourceKind: string;
  sourceId: string;
  role: string;
  order: number;
}

/** Remove an episode's track aggregate inside a caller-owned transaction. */
export function clearEpisodeTracksForRestore(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const ids = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)))
    .all()
    .map((row) => row.id);
  for (const id of ids) {
    db.delete(videoCandidates).where(eq(videoCandidates.trackId, id)).run();
    db.delete(videoTrackStoryboards).where(eq(videoTrackStoryboards.videoTrackId, id)).run();
    db.delete(videoTrackReferences).where(eq(videoTrackReferences.videoTrackId, id)).run();
    db.delete(videoTracks).where(eq(videoTracks.id, id)).run();
  }
  return domainSuccess({ count: ids.length }, [projectChange("video_tracks", { projectId })]);
}

/** Restore authored tracks after storyboards, resetting all generated media state. */
export function restoreEpisodeTracks(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
  rows: RestorableTrackRow[],
  storyboardRows: RestorableTrackStoryboardRow[],
  referenceRows: RestorableTrackReferenceRow[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const trackIds = new Set(rows.map((row) => row.id));
  if (
    trackIds.size !== rows.length ||
    storyboardRows.some((row) => !trackIds.has(row.videoTrackId)) ||
    referenceRows.some((row) => !trackIds.has(row.videoTrackId))
  ) {
    return domainFailure("invalid_relation", "Snapshot track relations are invalid");
  }
  const timestamp = now();
  for (const row of rows) {
    db.insert(videoTracks)
      .values({
        ...row,
        projectId,
        scriptEpisodeId: episodeId,
        storyboardImagePath: null,
        lastFrameImagePath: null,
        selectedCandidateId: null,
        state: "idle",
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  for (const row of storyboardRows)
    db.insert(videoTrackStoryboards).values({ ...row, projectId }).run();
  for (const row of referenceRows)
    db.insert(videoTrackReferences).values({ ...row, projectId }).run();
  return domainSuccess({ count: rows.length }, [
    projectChange("video_tracks", { projectId, scriptEpisodeId: episodeId }),
  ]);
}
