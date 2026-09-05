import {
  type MarkArtLandDb,
  projects,
  scriptEpisodes,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { ClipBriefSchema, newId, normalizeResolution, now } from "@markartland/shared";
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

  const episode = db
    .select({ structured: scriptEpisodes.structured })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.id, scriptEpisodeId), eq(scriptEpisodes.projectId, projectId)))
    .get();
  const clipBrief = ClipBriefSchema.safeParse(
    episode?.structured && typeof episode.structured === "object"
      ? (episode.structured as { clipBrief?: unknown }).clipBrief
      : undefined,
  );
  const aspects: Array<string | null> = clipBrief.success ? clipBrief.data.aspects : [null];
  const project = db
    .select({ imageQuality: projects.imageQuality })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const resolution = clipBrief.success ? normalizeResolution(project?.imageQuality) : null;

  // Existing tracks for this episode, and the storyboards already bound to one.
  const existingTracks = db
    .select({ id: videoTracks.id, order: videoTracks.order, aspect: videoTracks.aspectRatio })
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
    )
    .all();
  const existingTrackIds = existingTracks.map((track) => track.id);
  const trackedStoryboardAspectKeys = new Set<string>();
  if (existingTrackIds.length > 0) {
    const trackAspects = new Map(existingTracks.map((track) => [track.id, track.aspect] as const));
    const memberships = db
      .select({
        storyboardId: videoTrackStoryboards.storyboardId,
        videoTrackId: videoTrackStoryboards.videoTrackId,
      })
      .from(videoTrackStoryboards)
      .where(inArray(videoTrackStoryboards.videoTrackId, existingTrackIds))
      .all();
    for (const membership of memberships) {
      trackedStoryboardAspectKeys.add(
        `${membership.storyboardId}:${trackAspects.get(membership.videoTrackId) ?? ""}`,
      );
    }
  }

  let order = existingTracks.reduce((max, t) => Math.max(max, t.order + 1), 0);
  const timestamp = now();
  const trackIds: string[] = [];
  for (const row of rows) {
    for (const aspect of aspects) {
      const key = `${row.id}:${aspect ?? ""}`;
      if (trackedStoryboardAspectKeys.has(key)) continue;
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
          ...(aspect ? { aspectRatio: aspect, resolution } : {}),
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
      trackedStoryboardAspectKeys.add(key);
      trackIds.push(trackId);
    }
  }

  return trackIds;
}

export function hasEpisodeTracks(
  db: MarkArtLandDb,
  projectId: string,
  scriptEpisodeId: string,
): boolean {
  return (
    db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(
        and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
      )
      .get() !== undefined
  );
}
