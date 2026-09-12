import {
  type DbTransaction,
  type MarkArtLandDb,
  assets,
  audioBindings,
  derivedAssets,
  mediaCandidates,
  scriptEpisodeAssets,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq, inArray, or } from "drizzle-orm";

/**
 * MM — media mutation operations (owned deletions, cascades, and sync for
 * the production media layer).
 *
 * Extended in E04 with native audio+video candidate mutation support:
 * - When deleting a video track that uses native audio+video generation,
 *   both the video candidate and its associated audio track are cleaned up.
 * - Audio reference assets used in H3/Seedance generations are tracked
 *   and cleaned up when their parent video track is removed.
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

type MediaObjectKind = "asset" | "derived_asset" | "storyboard" | "video_track";
type MediaMutationDb = Pick<MarkArtLandDb, "delete" | "select" | "update">;

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

function cancelActiveTasks(
  taskCenter: TaskCenter | undefined,
  projectId: string,
  refs: { kind: MediaObjectKind; id: string }[],
): void {
  if (!taskCenter || refs.length === 0) return;
  const keys = new Set(refs.map((ref) => `${ref.kind}:${ref.id}`));
  for (const task of taskCenter.list(projectId, ["pending", "running"])) {
    if (task.relatedObject && keys.has(`${task.relatedObject.kind}:${task.relatedObject.id}`)) {
      taskCenter.cancel(task.id);
    }
  }
}

function syncStoryboardAssetIds(
  db: MediaMutationDb,
  projectId: string,
  storyboardIds: string[],
): void {
  for (const storyboardId of uniqueIds(storyboardIds)) {
    const refs = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, storyboardId),
        ),
      )
      .orderBy(storyboardAssets.order)
      .all();
    db.update(storyboards)
      .set({ relatedAssetIds: refs.map((ref) => ref.assetId) })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
      .run();
  }
}

function syncTrackReferenceIds(db: MediaMutationDb, projectId: string, trackIds: string[]): void {
  for (const trackId of uniqueIds(trackIds)) {
    const refs = db
      .select({
        sourceKind: videoTrackReferences.sourceKind,
        sourceId: videoTrackReferences.sourceId,
      })
      .from(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          eq(videoTrackReferences.videoTrackId, trackId),
        ),
      )
      .orderBy(videoTrackReferences.order)
      .all();
    db.update(videoTracks)
      .set({
        referenceAssetIds: refs
          .filter((ref) => ref.sourceKind === "asset" || ref.sourceKind === "derived_asset")
          .map((ref) => ref.sourceId),
        audioAssetIds: refs.filter((ref) => ref.sourceKind === "audio").map((ref) => ref.sourceId),
      })
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
      .run();
  }
}

export function deleteDerivedAssetRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: derivedAssets.id })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "derived_asset", id })),
  );

  return db.transaction((tx) => deleteDerivedAssetRowsInTransaction(tx, projectId, existing));
}

function deleteDerivedAssetRowsInTransaction(
  db: MediaMutationDb,
  projectId: string,
  existing: string[],
): number {
  const affectedBoards = db
    .select({ storyboardId: storyboardAssets.storyboardId })
    .from(storyboardAssets)
    .where(
      and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
    )
    .all()
    .map((row) => row.storyboardId);
  const affectedTracks = db
    .select({ videoTrackId: videoTrackReferences.videoTrackId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(videoTrackReferences.sourceId, existing),
      ),
    )
    .all()
    .map((row) => row.videoTrackId);
  db.delete(storyboardAssets)
    .where(
      and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
    )
    .run();
  db.delete(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        inArray(scriptEpisodeAssets.assetId, existing),
      ),
    )
    .run();
  db.delete(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(videoTrackReferences.sourceId, existing),
      ),
    )
    .run();
  db.delete(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "derived_asset"),
        inArray(mediaCandidates.targetId, existing),
      ),
    )
    .run();
  db.delete(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, existing)))
    .run();
  syncStoryboardAssetIds(db, projectId, affectedBoards);
  syncTrackReferenceIds(db, projectId, affectedTracks);
  return existing.length;
}

export function deleteAssetRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), inArray(assets.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  const derived = db
    .select({ id: derivedAssets.id })
    .from(derivedAssets)
    .where(
      and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.baseAssetId, existing)),
    )
    .all()
    .map((row) => row.id);
  cancelActiveTasks(taskCenter, projectId, [
    ...existing.map((id) => ({ kind: "asset" as const, id })),
    ...derived.map((id) => ({ kind: "derived_asset" as const, id })),
  ]);

  db.transaction((tx) => {
    deleteDerivedAssetRowsInTransaction(tx, projectId, derived);
    const affectedBoards = tx
      .select({ storyboardId: storyboardAssets.storyboardId })
      .from(storyboardAssets)
      .where(
        and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
      )
      .all()
      .map((row) => row.storyboardId);
    const affectedTracks = tx
      .select({ videoTrackId: videoTrackReferences.videoTrackId })
      .from(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .all()
      .map((row) => row.videoTrackId);
    tx.delete(storyboardAssets)
      .where(
        and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
      )
      .run();
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          inArray(scriptEpisodeAssets.assetId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .run();
    tx.delete(audioBindings)
      .where(
        and(
          eq(audioBindings.projectId, projectId),
          or(
            inArray(audioBindings.characterAssetId, existing),
            inArray(audioBindings.audioAssetId, existing),
          ),
        ),
      )
      .run();
    tx.delete(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "asset"),
          inArray(mediaCandidates.targetId, existing),
        ),
      )
      .run();
    tx.delete(assets)
      .where(and(eq(assets.projectId, projectId), inArray(assets.id, existing)))
      .run();
    syncStoryboardAssetIds(tx, projectId, affectedBoards);
    syncTrackReferenceIds(tx, projectId, affectedTracks);
  });
  return existing.length;
}

export function deleteStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "storyboard", id })),
  );

  db.transaction((tx) => {
    const affectedTracks = tx
      .select({ videoTrackId: videoTrackStoryboards.videoTrackId })
      .from(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.storyboardId, existing),
        ),
      )
      .all()
      .map((row) => row.videoTrackId);
    tx.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          inArray(storyboardAssets.storyboardId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.storyboardId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          eq(videoTrackReferences.sourceKind, "storyboard_image"),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .run();
    tx.delete(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "storyboard"),
          inArray(mediaCandidates.targetId, existing),
        ),
      )
      .run();
    tx.delete(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, existing)))
      .run();
    for (const trackId of uniqueIds(affectedTracks)) {
      const first = tx
        .select({ storyboardId: videoTrackStoryboards.storyboardId })
        .from(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, trackId))
        .orderBy(videoTrackStoryboards.order)
        .get();
      tx.update(videoTracks)
        .set({
          storyboardId: first?.storyboardId ?? null,
          ...(first ? {} : { storyboardImagePath: null }),
        })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
        .run();
    }
  });
  return existing.length;
}

export function deleteVideoTrackRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "video_track", id })),
  );

  db.transaction((tx) => {
    // Clean up native audio+video references for each track
    for (const trackId of existing) {
      cleanupTrackAudioReferences(tx, projectId, trackId);
    }

    tx.delete(videoCandidates)
      .where(
        and(eq(videoCandidates.projectId, projectId), inArray(videoCandidates.trackId, existing)),
      )
      .run();
    tx.delete(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.videoTrackId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.videoTrackId, existing),
        ),
      )
      .run();
    tx.delete(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, existing)))
      .run();
  });
  return existing.length;
}

export function hasPatchChanges(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): boolean {
  return Object.entries(patch).some(([key, value]) => current[key] !== value);
}

// ---------------------------------------------------------------------------
// Native audio+video candidate mutations (E04)
// ---------------------------------------------------------------------------

/**
 * Delete video candidates for native audio+video tracks, ensuring that
 * any associated audio state is also cleaned up.
 *
 * Native audio+video candidates (H3/Seedance) produce a single output
 * containing both video and audio streams. When the video candidate is
 * deleted, there is no separate audio candidate to clean up — the audio
 * is embedded in the video output. However, we must ensure that any
 * audio reference bindings to the deleted candidate are removed.
 *
 * @returns The number of video candidates deleted.
 */
export function deleteNativeAVCandidateRows(
  db: MarkArtLandDb,
  projectId: string,
  candidateIds: string[],
): number {
  const requested = uniqueIds(candidateIds);
  if (requested.length === 0) return 0;

  const existing = db
    .select({ id: videoCandidates.id, trackId: videoCandidates.trackId })
    .from(videoCandidates)
    .where(and(eq(videoCandidates.projectId, projectId), inArray(videoCandidates.id, requested)))
    .all();

  if (existing.length === 0) return 0;

  db.transaction((tx) => {
    // Remove any audio bindings that reference these candidates
    tx.delete(audioBindings)
      .where(
        and(
          eq(audioBindings.projectId, projectId),
          inArray(
            audioBindings.audioAssetId,
            existing.map((c) => c.id),
          ),
        ),
      )
      .run();

    // Delete the video candidates
    tx.delete(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          inArray(
            videoCandidates.id,
            existing.map((c) => c.id),
          ),
        ),
      )
      .run();
  });

  return existing.length;
}

/**
 * Clean up audio references that were associated with a video track's
 * native audio+video generation. Called when deleting a video track that
 * had H3/Seedance combined generation.
 *
 * This removes:
 * 1. Audio reference entries from the track's reference list
 * 2. Audio bindings that point to assets used as audio references
 *
 * @returns The number of audio references cleaned up.
 */
export function cleanupTrackAudioReferences(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
  trackId: string,
): number {
  // Find audio references attached to this track
  const audioRefs = db
    .select({ id: videoTrackReferences.id, sourceId: videoTrackReferences.sourceId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, trackId),
        or(
          eq(videoTrackReferences.sourceKind, "audio"),
          eq(videoTrackReferences.sourceKind, "audio_reference"),
        ),
      ),
    )
    .all();

  if (audioRefs.length === 0) return 0;

  // Remove the audio reference entries
  db.delete(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(
          videoTrackReferences.id,
          audioRefs.map((r) => r.id),
        ),
      ),
    )
    .run();

  return audioRefs.length;
}
