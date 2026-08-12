import {
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  scriptEpisodes,
  versionSnapshots,
} from "@markartland/db";
import { now, projectChange } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
} from "../episodeRevisionSerializer";
import { snapshotEpisodeBeforeMutation } from "../episodeRevisionSnapshot";
import {
  type DomainFailure,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import {
  type RestorableStoryboardAssetRow,
  type RestorableStoryboardRow,
  restoreEpisodeStoryboards,
} from "./storyboardCommands";
import {
  type RestorableTrackReferenceRow,
  type RestorableTrackRow,
  type RestorableTrackStoryboardRow,
  clearEpisodeTracksForRestore,
  restoreEpisodeTracks,
} from "./trackCommands";

export type EpisodeRevisionReason = "save_point" | "bulk_edit" | "restore";

class RevisionAbort extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

function validContext(context: OperationContext, episodeId: unknown) {
  if (!context || typeof context !== "object")
    return domainFailure("invalid_input", "operation context is required");
  const projectId = typeof context.projectId === "string" ? context.projectId.trim() : "";
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (typeof episodeId !== "string" || !episodeId.trim())
    return domainFailure("invalid_input", "episodeId is required");
  if (!Number.isInteger(context.expectedVersion) || (context.expectedVersion ?? -1) < 0)
    return domainFailure("invalid_input", "expectedVersion must be a non-negative integer");
  return projectId;
}

function validNote(note: string | undefined) {
  if (note !== undefined && typeof note !== "string")
    return domainFailure("invalid_input", "note must be a string");
  return note !== undefined && note.length > 200
    ? domainFailure("invalid_input", "note must not exceed 200 characters")
    : null;
}

/**
 * CAS save point. The snapshot and monotonic head advance are one transaction;
 * a stale client never gets a server-side freshly-read expectedVersion.
 */
export function saveEpisodeRevision(
  db: MarkArtLandDb,
  context: OperationContext,
  episodeId: string,
  input: { reason: Exclude<EpisodeRevisionReason, "restore">; note?: string },
) {
  const projectId = validContext(context, episodeId);
  if (typeof projectId !== "string") return projectId;
  if (!input || typeof input !== "object")
    return domainFailure("invalid_input", "revision input is required");
  if (input.reason !== "save_point" && input.reason !== "bulk_edit")
    return domainFailure("invalid_input", "Invalid episode revision reason");
  const invalidNote = validNote(input.note);
  if (invalidNote) return invalidNote;
  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    return snapshotEpisodeBeforeMutation(transactionalDb, projectId, episodeId, {
      reason: input.reason,
      expectedVersion: context.expectedVersion,
      note: input.note,
    });
  });
}

function strictObjects<T extends object>(value: unknown): T[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) return null;
  return value as T[];
}

function validStableId(row: object): boolean {
  return "id" in row && typeof row.id === "string" && row.id.trim().length > 0;
}

function validatedRestoreCollections(target: ReturnType<typeof parseEpisodeRevisionSnapshot>) {
  if (!target || !target.episode || typeof target.episode !== "object") return null;
  const workspaces = strictObjects<Record<string, unknown>>(target.workspaces);
  const boards = strictObjects<RestorableStoryboardRow>(target.storyboards);
  const boardAssets = strictObjects<RestorableStoryboardAssetRow>(target.storyboardAssets);
  const tracks = strictObjects<RestorableTrackRow>(target.videoTracks);
  const trackBoards = strictObjects<RestorableTrackStoryboardRow>(target.videoTrackStoryboards);
  const trackRefs = strictObjects<RestorableTrackReferenceRow>(target.videoTrackReferences);
  if (!workspaces || !boards || !boardAssets || !tracks || !trackBoards || !trackRefs) return null;
  const collections = [workspaces, boards, boardAssets, tracks, trackBoards, trackRefs];
  if (collections.some((rows) => rows.some((row) => !validStableId(row)))) return null;
  if (
    !target.episode ||
    !Number.isInteger(target.episode.episode) ||
    (target.episode.episode as number) < 1 ||
    typeof target.episode.name !== "string" ||
    typeof target.episode.content !== "string" ||
    !target.episode.structured ||
    typeof target.episode.structured !== "object" ||
    Array.isArray(target.episode.structured)
  )
    return null;
  if (
    workspaces.some(
      (row) =>
        typeof row.kind !== "string" ||
        !row.kind.trim() ||
        typeof row.content !== "string" ||
        !row.structured ||
        typeof row.structured !== "object" ||
        Array.isArray(row.structured),
    )
  )
    return null;
  if (
    boards.some(
      (row) =>
        !Number.isInteger(row.episode) ||
        row.episode < 1 ||
        !Number.isInteger(row.sceneNo) ||
        !Number.isInteger(row.order) ||
        typeof row.durationSec !== "number" ||
        !Number.isFinite(row.durationSec) ||
        row.durationSec <= 0 ||
        (row.trackId !== null && typeof row.trackId !== "string") ||
        typeof row.visualPrompt !== "string" ||
        !row.videoDesc ||
        typeof row.videoDesc !== "object" ||
        !Array.isArray(row.relatedAssetIds) ||
        row.relatedAssetIds.some((id) => typeof id !== "string") ||
        typeof row.subtitle !== "string",
    )
  )
    return null;
  if (
    boardAssets.some(
      (row) =>
        typeof row.storyboardId !== "string" ||
        typeof row.assetId !== "string" ||
        typeof row.assetKind !== "string" ||
        !Number.isInteger(row.order),
    )
  )
    return null;
  if (
    tracks.some(
      (row) =>
        !Number.isInteger(row.order) ||
        (row.storyboardId !== null && typeof row.storyboardId !== "string") ||
        typeof row.prompt !== "string" ||
        !Array.isArray(row.referenceAssetIds) ||
        typeof row.durationSec !== "number" ||
        !Number.isFinite(row.durationSec) ||
        row.durationSec <= 0 ||
        (row.model !== null && typeof row.model !== "string") ||
        (row.aspectRatio !== null && typeof row.aspectRatio !== "string") ||
        (row.resolution !== null && typeof row.resolution !== "string") ||
        !Array.isArray(row.audioAssetIds),
    )
  )
    return null;
  if (
    trackBoards.some(
      (row) =>
        typeof row.videoTrackId !== "string" ||
        typeof row.storyboardId !== "string" ||
        !Number.isInteger(row.order),
    ) ||
    trackRefs.some(
      (row) =>
        typeof row.videoTrackId !== "string" ||
        typeof row.sourceKind !== "string" ||
        typeof row.sourceId !== "string" ||
        typeof row.role !== "string" ||
        !Number.isInteger(row.order),
    )
  )
    return null;
  const boardIds = new Set(boards.map((row) => row.id));
  const trackIds = new Set(tracks.map((row) => row.id));
  if (boardAssets.some((row) => !boardIds.has(row.storyboardId))) return null;
  if (trackBoards.some((row) => !trackIds.has(row.videoTrackId) || !boardIds.has(row.storyboardId)))
    return null;
  if (trackRefs.some((row) => !trackIds.has(row.videoTrackId))) return null;
  return { workspaces, boards, boardAssets, tracks, trackBoards, trackRefs };
}

/** Restore an old payload as a new revision, never moving the head backwards. */
export function restoreEpisodeRevision(
  db: MarkArtLandDb,
  context: OperationContext,
  episodeId: string,
  snapshotId: string,
  input: { confirmDestructive: boolean; note?: string },
) {
  const projectId = validContext(context, episodeId);
  if (typeof projectId !== "string") return projectId;
  if (!input || typeof input !== "object")
    return domainFailure("invalid_input", "restore input is required");
  if (typeof snapshotId !== "string" || !snapshotId.trim())
    return domainFailure("invalid_input", "snapshotId is required");
  const invalidNote = validNote(input.note);
  if (invalidNote) return invalidNote;
  if (!input.confirmDestructive)
    return domainFailure("invalid_input", "confirmDestructive is required for restore");
  const candidate = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.id, snapshotId),
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .get();
  const target = candidate ? parseEpisodeRevisionSnapshot(candidate.snapshot) : null;
  const restoreCollections = validatedRestoreCollections(target);
  if (!candidate || !target) return domainFailure("not_found", "Revision snapshot not found");
  if (!restoreCollections)
    return domainFailure("invalid_input", "Revision snapshot contains invalid aggregate rows");
  try {
    return db.transaction((tx) => {
      const transactionalDb = tx as unknown as MarkArtLandDb;
      const preRestore = snapshotEpisodeBeforeMutation(transactionalDb, projectId, episodeId, {
        reason: "restore",
        expectedVersion: context.expectedVersion,
        note: input.note,
      });
      if (!preRestore.ok) throw new RevisionAbort(preRestore);
      const nextVersion = preRestore.version;

      const targetEpisode = target.episode;
      tx.update(scriptEpisodes)
        .set({
          episode: Number(targetEpisode.episode),
          name: String(targetEpisode.name ?? ""),
          content: String(targetEpisode.content ?? ""),
          structured: (targetEpisode.structured as Record<string, unknown>) ?? {},
          updatedAt: now(),
        })
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .run();

      tx.delete(episodeProductionWorkspaces)
        .where(
          and(
            eq(episodeProductionWorkspaces.projectId, projectId),
            eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
          ),
        )
        .run();
      for (const workspace of restoreCollections.workspaces) {
        tx.insert(episodeProductionWorkspaces)
          .values({
            id: String(workspace.id),
            projectId,
            scriptEpisodeId: episodeId,
            kind: String(workspace.kind),
            content: String(workspace.content ?? ""),
            structured: (workspace.structured as Record<string, unknown>) ?? {},
            version: nextVersion,
            updatedAt: now(),
          })
          .run();
      }

      const clearTracks = clearEpisodeTracksForRestore(transactionalDb, context, episodeId);
      if (!clearTracks.ok) throw new RevisionAbort(clearTracks);
      const restoreBoards = restoreEpisodeStoryboards(
        transactionalDb,
        context,
        episodeId,
        restoreCollections.boards,
        restoreCollections.boardAssets,
      );
      if (!restoreBoards.ok) throw new RevisionAbort(restoreBoards);
      const restoreTracks = restoreEpisodeTracks(
        transactionalDb,
        context,
        episodeId,
        restoreCollections.tracks,
        restoreCollections.trackBoards,
        restoreCollections.trackRefs,
      );
      if (!restoreTracks.ok) throw new RevisionAbort(restoreTracks);
      return domainSuccess(
        { restoredSnapshotId: snapshotId, restoredFromVersion: candidate.version },
        [projectChange("episode_revision", { projectId, scriptEpisodeId: episodeId })],
        { version: nextVersion },
      );
    });
  } catch (error) {
    if (error instanceof RevisionAbort) return error.failure;
    throw error;
  }
}
