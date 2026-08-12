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
import { and, eq } from "drizzle-orm";
import { deleteVideoTrackRows, hasPatchChanges } from "../mediaMutations";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type RelationDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;
type TransactionalRelationDb = RelationDb & {
  transaction<T>(callback: (tx: RelationDb) => T): T;
};
type Reference = { sourceKind: string; sourceId: string; role?: string };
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
  return withRelationTransaction(db, (tx) => {
    const track = tx
      .select()
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
      .get();
    if (!track) return domainFailure("not_found", "Video track not found");
    if (!validateStoryboards(tx, projectId, unique))
      return domainFailure("invalid_relation", "Storyboard does not belong to project");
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
    if (update.changes !== 1) return domainFailure("operation_failed", "Video track disappeared");
    return domainSuccess({ count: unique.length, storyboardIds: unique }, [
      projectChange("video_tracks", { projectId, objectId: videoTrackId }),
    ]);
  });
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
  return withRelationTransaction(db, (tx) => {
    if (
      !tx
        .select({ id: videoTracks.id })
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .get()
    )
      return domainFailure("not_found", "Video track not found");
    if (unique.some((ref) => !validReference(tx, projectId, ref)))
      return domainFailure("invalid_relation", "Track reference does not belong to project");
    tx.delete(videoTrackReferences)
      .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
      .run();
    for (const [order, ref] of unique.entries())
      tx.insert(videoTrackReferences)
        .values({
          id: newId("vtr"),
          projectId,
          videoTrackId,
          sourceKind: ref.sourceKind,
          sourceId: ref.sourceId,
          role: ref.role ?? "reference_image",
          order,
        })
        .run();
    const update = tx
      .update(videoTracks)
      .set({
        referenceAssetIds: unique
          .filter((ref) => ref.sourceKind === "asset" || ref.sourceKind === "derived_asset")
          .map((ref) => ref.sourceId),
        audioAssetIds: unique
          .filter((ref) => ref.sourceKind === "audio")
          .map((ref) => ref.sourceId),
        updatedAt: now(),
      })
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
      .run();
    if (update.changes !== 1) return domainFailure("operation_failed", "Video track disappeared");
    return domainSuccess({ count: unique.length, refs: unique }, [
      projectChange("video_tracks", { projectId, objectId: videoTrackId }),
    ]);
  });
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
