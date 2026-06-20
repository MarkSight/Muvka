import {
  type MarkArtLandDb,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";

/**
 * Build video tracks for an episode from its storyboards — one track per
 * storyboard row (each storyboard is one shot → one video clip). Idempotent:
 * storyboards already linked to a track are skipped, so re-running only picks
 * up newly added storyboards and new tracks append after the existing ones.
 *
 * This is the single source of truth for the storyboard → track projection.
 * It runs eagerly the moment storyboards are written (so tracks are "ready
 * immediately") and again as a cheap reconcile whenever the tracks for an
 * episode are read — no manual "build tracks" step is required.
 */
export function buildEpisodeTracks(
  db: MarkArtLandDb,
  projectId: string,
  scriptEpisodeId: string,
): string[] {
  const rows = db
    .select()
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(storyboards.order))
    .all();
  if (rows.length === 0) return [];

  // Existing tracks for this episode, and the storyboards already bound to one.
  const existingTracks = db
    .select({ id: videoTracks.id, order: videoTracks.order })
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
    )
    .all();
  const trackedStoryboardIds =
    existingTracks.length > 0
      ? new Set(
          db
            .select({ storyboardId: videoTrackStoryboards.storyboardId })
            .from(videoTrackStoryboards)
            .where(
              inArray(
                videoTrackStoryboards.videoTrackId,
                existingTracks.map((t) => t.id),
              ),
            )
            .all()
            .map((m) => m.storyboardId),
        )
      : new Set<string>();

  let order = existingTracks.reduce((max, t) => Math.max(max, t.order + 1), 0);
  const timestamp = now();
  const trackIds: string[] = [];
  for (const row of rows) {
    if (trackedStoryboardIds.has(row.id)) continue;
    const trackId = newId("trk");
    db.insert(videoTracks)
      .values({
        id: trackId,
        projectId,
        scriptEpisodeId,
        order: order++,
        storyboardId: row.id,
        durationSec: row.durationSec > 0 ? row.durationSec : 5,
        storyboardImagePath: row.imagePath,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: newId("vts"),
        projectId,
        videoTrackId: trackId,
        storyboardId: row.id,
        order: 0,
      })
      .onConflictDoNothing()
      .run();
    trackIds.push(trackId);
  }

  return trackIds;
}
