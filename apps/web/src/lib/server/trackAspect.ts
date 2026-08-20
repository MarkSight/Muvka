import type { MarkArtLandDb } from "@markartland/db";
import { deliveryGateRuns, mediaCandidates, projects, videoTracks } from "@markartland/db";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { and, desc, eq } from "drizzle-orm";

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
  | "manual"
  | "stale"
  | "legacy_unchecked"
  | "unchecked";

export interface ClipDeliveryStatus {
  complete: boolean;
  missingAspects: PromoDeliveryAspect[];
  blockers: Partial<Record<PromoDeliveryAspect, PromoDeliveryBlocker>>;
}

/**
 * Resolves delivery from the selected composite and its most recent gate fact. Older track
 * selections and JSON gate payloads remain visible as unchecked rather than being promoted to
 * delivery completion.
 */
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
      continue;
    }

    const composite = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.targetKind, "video_track"),
          eq(mediaCandidates.targetId, track.id),
          eq(mediaCandidates.mediaKind, "video_composite"),
          eq(mediaCandidates.selected, true),
        ),
      )
      .orderBy(
        desc(mediaCandidates.selectedAt),
        desc(mediaCandidates.createdAt),
        desc(mediaCandidates.id),
      )
      .get();
    if (!composite) {
      missingAspects.push(aspect);
      blockers[aspect] = "missing_composite";
      continue;
    }

    const gate = db
      .select({ status: deliveryGateRuns.status })
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, input.projectId),
          eq(deliveryGateRuns.candidateKind, "media_candidate"),
          eq(deliveryGateRuns.candidateId, composite.id),
        ),
      )
      .orderBy(desc(deliveryGateRuns.createdAt), desc(deliveryGateRuns.id))
      .get();
    const blocker = deliveryGateBlocker(gate?.status, composite.errorReason);
    if (blocker) {
      missingAspects.push(aspect);
      blockers[aspect] = blocker;
    }
  }

  return { complete: missingAspects.length === 0, missingAspects, blockers };
}

function deliveryGateBlocker(
  status: string | null | undefined,
  legacyErrorReason: string | null,
): PromoDeliveryBlocker | null {
  switch (status) {
    case "pass":
      return null;
    case "fail":
      return "gate_failed";
    case "manual":
      return "manual";
    case "stale":
      return "stale";
    case "pending":
    case "unchecked":
      return "unchecked";
    case undefined:
    case null:
      return hasLegacyGateEvidence(legacyErrorReason) ? "legacy_unchecked" : "unchecked";
    default:
      return "unchecked";
  }
}

function hasLegacyGateEvidence(errorReason: string | null): boolean {
  if (!errorReason) return false;
  try {
    const parsed: unknown = JSON.parse(errorReason);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "gate" in parsed &&
      (["pass", "manual", "fail"] as const).includes(
        (parsed as { gate?: unknown }).gate as "pass" | "manual" | "fail",
      )
    );
  } catch {
    return false;
  }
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
