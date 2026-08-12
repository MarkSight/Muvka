import {
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";

export const EPISODE_REVISION_OBJECT_KIND_PREFIX = "episode_production:";
export const EPISODE_REVISION_SCHEMA_VERSION = 1;

export interface EpisodeRevisionSnapshot {
  schemaVersion: number;
  episode: Record<string, unknown>;
  workspaces: Record<string, unknown>[];
  storyboards: Record<string, unknown>[];
  storyboardAssets: Record<string, unknown>[];
  videoTracks: Record<string, unknown>[];
  videoTrackStoryboards: Record<string, unknown>[];
  videoTrackReferences: Record<string, unknown>[];
  [opaqueField: string]: unknown;
}

export function episodeRevisionObjectKind(episodeId: string): string {
  return `${EPISODE_REVISION_OBJECT_KIND_PREFIX}${episodeId}`;
}

/**
 * Serialize only authored episode state. Generated files, candidates, jobs,
 * usage, audit data and worker lifecycle fields deliberately stay outside the
 * revision aggregate and therefore can never be resurrected by restore.
 */
export function serializeEpisodeRevision(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
): EpisodeRevisionSnapshot | null {
  const episode = db
    .select({
      id: scriptEpisodes.id,
      episode: scriptEpisodes.episode,
      name: scriptEpisodes.name,
      content: scriptEpisodes.content,
      structured: scriptEpisodes.structured,
    })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return null;

  const boards = db
    .select({
      id: storyboards.id,
      episode: storyboards.episode,
      sceneNo: storyboards.sceneNo,
      order: storyboards.order,
      durationSec: storyboards.durationSec,
      trackId: storyboards.trackId,
      visualPrompt: storyboards.visualPrompt,
      videoDesc: storyboards.videoDesc,
      relatedAssetIds: storyboards.relatedAssetIds,
      subtitle: storyboards.subtitle,
    })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .orderBy(asc(storyboards.order), asc(storyboards.id))
    .all();
  const boardIds = boards.map((row) => row.id);

  const tracks = db
    .select({
      id: videoTracks.id,
      order: videoTracks.order,
      storyboardId: videoTracks.storyboardId,
      prompt: videoTracks.prompt,
      referenceAssetIds: videoTracks.referenceAssetIds,
      durationSec: videoTracks.durationSec,
      model: videoTracks.model,
      aspectRatio: videoTracks.aspectRatio,
      resolution: videoTracks.resolution,
      audioAssetIds: videoTracks.audioAssetIds,
    })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)))
    .orderBy(asc(videoTracks.order), asc(videoTracks.id))
    .all();
  const trackIds = tracks.map((row) => row.id);

  return {
    schemaVersion: EPISODE_REVISION_SCHEMA_VERSION,
    episode,
    workspaces: db
      .select({
        id: episodeProductionWorkspaces.id,
        kind: episodeProductionWorkspaces.kind,
        content: episodeProductionWorkspaces.content,
        structured: episodeProductionWorkspaces.structured,
      })
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        ),
      )
      .orderBy(asc(episodeProductionWorkspaces.kind), asc(episodeProductionWorkspaces.id))
      .all(),
    storyboards: boards,
    storyboardAssets:
      boardIds.length === 0
        ? []
        : db
            .select({
              id: storyboardAssets.id,
              storyboardId: storyboardAssets.storyboardId,
              assetId: storyboardAssets.assetId,
              assetKind: storyboardAssets.assetKind,
              order: storyboardAssets.order,
            })
            .from(storyboardAssets)
            .where(
              and(
                eq(storyboardAssets.projectId, projectId),
                inArray(storyboardAssets.storyboardId, boardIds),
              ),
            )
            .orderBy(asc(storyboardAssets.storyboardId), asc(storyboardAssets.order))
            .all(),
    videoTracks: tracks,
    videoTrackStoryboards:
      trackIds.length === 0
        ? []
        : db
            .select({
              id: videoTrackStoryboards.id,
              videoTrackId: videoTrackStoryboards.videoTrackId,
              storyboardId: videoTrackStoryboards.storyboardId,
              order: videoTrackStoryboards.order,
            })
            .from(videoTrackStoryboards)
            .where(
              and(
                eq(videoTrackStoryboards.projectId, projectId),
                inArray(videoTrackStoryboards.videoTrackId, trackIds),
              ),
            )
            .orderBy(asc(videoTrackStoryboards.videoTrackId), asc(videoTrackStoryboards.order))
            .all(),
    videoTrackReferences:
      trackIds.length === 0
        ? []
        : db
            .select({
              id: videoTrackReferences.id,
              videoTrackId: videoTrackReferences.videoTrackId,
              sourceKind: videoTrackReferences.sourceKind,
              sourceId: videoTrackReferences.sourceId,
              role: videoTrackReferences.role,
              order: videoTrackReferences.order,
            })
            .from(videoTrackReferences)
            .where(
              and(
                eq(videoTrackReferences.projectId, projectId),
                inArray(videoTrackReferences.videoTrackId, trackIds),
              ),
            )
            .orderBy(asc(videoTrackReferences.videoTrackId), asc(videoTrackReferences.order))
            .all(),
  };
}

export function parseEpisodeRevisionSnapshot(value: string): EpisodeRevisionSnapshot | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !parsed.episode) return null;
    for (const field of [
      "workspaces",
      "storyboards",
      "storyboardAssets",
      "videoTracks",
      "videoTrackStoryboards",
      "videoTrackReferences",
    ]) {
      if (!Array.isArray(parsed[field])) return null;
    }
    return parsed as EpisodeRevisionSnapshot;
  } catch {
    return null;
  }
}
