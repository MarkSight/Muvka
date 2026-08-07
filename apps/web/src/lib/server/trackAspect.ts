import type { MarkArtLandDb } from "@markartland/db";
import { projects, videoTracks } from "@markartland/db";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { and, eq } from "drizzle-orm";

export type TrackAspectSource = "request" | "track" | "project" | "default";

export interface TrackAspectRequest {
  aspect?: string | null;
  resolution?: string | null;
}

export interface ResolvedTrackAspect {
  aspect: string;
  resolution: string;
  source: TrackAspectSource;
}

export type PromoDeliveryAspect = "16:9" | "9:16";
export type PromoDeliveryBlocker =
  | "missing_video"
  | "missing_composite"
  | "gate_failed"
  | "awaiting_manual_review";

export interface ClipDeliveryStatus {
  complete: boolean;
  missingAspects: PromoDeliveryAspect[];
  blockers: Partial<Record<PromoDeliveryAspect, PromoDeliveryBlocker>>;
}

/** A promo clip is complete when every recipe aspect has a selected video candidate. */
export function clipDeliveryStatus(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    scriptEpisodeId: string;
    aspects: readonly PromoDeliveryAspect[];
  },
): ClipDeliveryStatus {
  const tracks = db
    .select()
    .from(videoTracks)
    .where(
      and(
        eq(videoTracks.projectId, input.projectId),
        eq(videoTracks.scriptEpisodeId, input.scriptEpisodeId),
      ),
    )
    .all();
  const missingAspects: PromoDeliveryAspect[] = [];
  const blockers: Partial<Record<PromoDeliveryAspect, PromoDeliveryBlocker>> = {};

  for (const aspect of input.aspects) {
    const track = tracks.find(
      (candidate) =>
        candidate.selectedCandidateId &&
        resolveTrackAspect(db, input.projectId, candidate.id).aspect === aspect,
    );
    if (!track) {
      missingAspects.push(aspect);
      blockers[aspect] = "missing_video";
    }
  }

  return { complete: missingAspects.length === 0, missingAspects, blockers };
}

const nonEmpty = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/** Resolve delivery dimensions through the single request → track → project → default chain. */
export function resolveTrackAspect(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
  requested?: TrackAspectRequest | null,
): ResolvedTrackAspect {
  const requestAspect = nonEmpty(requested?.aspect);
  const requestResolution = nonEmpty(requested?.resolution);
  const track = db
    .select({ aspect: videoTracks.aspectRatio, resolution: videoTracks.resolution })
    .from(videoTracks)
    .where(and(eq(videoTracks.id, trackId), eq(videoTracks.projectId, projectId)))
    .get();
  const project = db
    .select({ aspect: projects.videoRatio, resolution: projects.imageQuality })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();

  const projectAspect = nonEmpty(project?.aspect);
  const projectResolution = normalizeResolution(project?.resolution ?? DEFAULT_RESOLUTION);

  if (requestAspect) {
    return {
      aspect: requestAspect,
      resolution: normalizeResolution(requestResolution ?? projectResolution),
      source: "request",
    };
  }

  const trackAspect = nonEmpty(track?.aspect);
  if (trackAspect) {
    return {
      aspect: trackAspect,
      resolution: normalizeResolution(track?.resolution ?? projectResolution),
      source: "track",
    };
  }

  if (projectAspect) {
    return { aspect: projectAspect, resolution: projectResolution, source: "project" };
  }

  return {
    aspect: DEFAULT_VIDEO_RATIO,
    resolution: normalizeResolution(requestResolution ?? DEFAULT_RESOLUTION),
    source: "default",
  };
}
