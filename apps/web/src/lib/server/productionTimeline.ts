import {
  type ProductionResult,
  type RationalFps,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { DeliveryTimelineItemInput } from "./deliveryTimeline";

/**
 * H-01 — map the creative plan onto a delivery timeline (contracts.md PORTS: H).
 *
 * Edit-shot length and generation duration are DIFFERENT quantities: one
 * generation group may be cut into several shots and one shot may use only a
 * slice of a longer generated segment. The mapping therefore carries explicit
 * in/out (integer ms), rational fps, safe area, required overlay layers and
 * audio tracks per item — nothing is inferred from row counts or "the newest
 * candidate on the track". Completion is measured against the plan's expected
 * deliverable set, never against the number of artifacts that happen to exist.
 */

export interface TimelineSourceSelection {
  /** Generation group the media came from (stable id from the plan). */
  groupId: string;
  /** Candidate id backing the segment — a specific approved take. */
  candidateId: string;
  /** Content hash of the selected media; a stale selection must not compose. */
  contentHash: string;
  /** Full duration of the generated/recorded media in integer ms. */
  sourceDurationMs: number;
  /** True when the source media file contains a native audio track embedded
   * in the video container (e.g. H3 FL2VA/Ref2VA output). When true, the
   * compositor can read audio directly from the video file without needing
   * a separate audio track file. */
  hasNativeAudio?: boolean;
}

export interface PlanTimelineShot {
  shotId: string;
  groupId: string;
  /** Edit intent for this shot in the final film. */
  edit: { inMs: number; outMs: number };
  /** Overlay layers this shot requires, e.g. subtitle / cta_overlay / qr. */
  requiredLayers: string[];
  /** Audio tracks attached to this shot, e.g. dialogue / narration / music.
   * Use kind="native" to indicate the audio is embedded in the source video
   * (native audio from H3/Seedance generation). When kind="native", the path
   * field SHOULD be omitted — the compositor reads audio from the video file. */
  audioTracks: Array<{
    kind: "dialogue" | "narration" | "music" | "sfx" | "native";
    lineId?: string;
    /** Optional persisted audio file; native source audio is used when absent. */
    path?: string;
    startMs?: number;
    endMs?: number;
    volume?: number;
  }>;
  /** Burned-in subtitle cues. Times are relative to this shot's source range. */
  subtitleCues?: Array<{ lineId: string; startMs: number; endMs: number; text: string }>;
  /** Deterministic image/text overlays consumed by the compositor. */
  overlays?: Array<{
    kind: "image" | "text";
    path?: string;
    text?: string;
    startMs?: number;
    endMs?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }>;
  /** Textual safe-area note for deterministic overlays. */
  safeArea?: { margin: number };
}

export interface PlanTimelineDeliverable {
  deliverableId: string;
  kind: "main" | "episode" | "variant" | "attachment";
  fps: RationalFps;
  /** Output container spec the compositor must honour. */
  spec: { widthPx: number; heightPx: number; container: "mp4" | "mov" | "webm" | "gif" };
  shots: PlanTimelineShot[];
}

export interface BuildTimelineInput {
  deliverable: PlanTimelineDeliverable;
  /** Selections keyed by groupId — must cover every group the shots use. */
  selections: Record<string, TimelineSourceSelection>;
}

export interface PlannedTimelineItem extends DeliveryTimelineItemInput {
  shotId: string;
  groupId: string;
  candidateId: string;
  contentHash: string;
  requiredLayers: string[];
  audioTracks: Array<{
    kind: string;
    lineId?: string;
    path?: string;
    startMs?: number;
    endMs?: number;
    volume?: number;
  }>;
  subtitleCues: Array<{ lineId: string; startMs: number; endMs: number; text: string }>;
  overlays: Array<{
    kind: "image" | "text";
    path?: string;
    text?: string;
    startMs?: number;
    endMs?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }>;
}

export interface PlannedTimeline {
  deliverableId: string;
  fps: RationalFps;
  /** Output dimensions/container are authoritative for rendering. */
  spec: PlanTimelineDeliverable["spec"];
  totalDurationMs: number;
  items: PlannedTimelineItem[];
  /** Groups referenced by the plan but lacking a valid selection. */
  missingSelections: string[];
}

/**
 * Build the timeline item list for one deliverable. Pure — the persistence
 * path (previewDeliveryTimeline / startDeliveryTimeline) stays the owner of
 * the delivery_timelines tables; this only produces validated item inputs.
 */
export function buildDeliveryTimeline(
  input: BuildTimelineInput,
): ProductionResult<PlannedTimeline> {
  const { deliverable, selections } = input;
  if (
    !deliverable ||
    !deliverable.deliverableId ||
    !deliverable.fps ||
    !deliverable.spec ||
    !Number.isInteger(deliverable.spec.widthPx) ||
    deliverable.spec.widthPx <= 0 ||
    !Number.isInteger(deliverable.spec.heightPx) ||
    deliverable.spec.heightPx <= 0
  ) {
    return productionError("invalid_input", "deliverable_spec_required");
  }
  if (deliverable.shots.length === 0) {
    return productionError("invalid_input", "deliverable has no shots to compose");
  }
  const missingSelections: string[] = [];
  for (const shot of deliverable.shots) {
    const selection = selections[shot.groupId];
    if (!selection) {
      missingSelections.push(shot.groupId);
      continue;
    }
    if (
      !Number.isInteger(shot.edit.inMs) ||
      !Number.isInteger(shot.edit.outMs) ||
      !Number.isInteger(selection.sourceDurationMs) ||
      selection.sourceDurationMs < 0 ||
      shot.edit.inMs < 0 ||
      shot.edit.outMs <= shot.edit.inMs ||
      shot.edit.outMs > selection.sourceDurationMs
    ) {
      return productionError(
        "out_of_range",
        `shot ${shot.shotId} edit range exceeds its source media`,
        {
          details: {
            shotId: shot.shotId,
            inMs: shot.edit.inMs,
            outMs: shot.edit.outMs,
            sourceDurationMs: selection.sourceDurationMs,
          },
        },
      );
    }
  }
  if (missingSelections.length > 0) {
    return productionError("reference_unavailable", "selected groups have no approved candidate", {
      details: { missingSelections: [...new Set(missingSelections)] },
    });
  }

  const items: PlannedTimelineItem[] = [];
  let cursor = 0;
  for (const shot of deliverable.shots) {
    const selection = selections[shot.groupId];
    if (!selection) continue; // missing selections were rejected above
    const durationMs = shot.edit.outMs - shot.edit.inMs;

    // Build audio tracks: include explicit tracks plus a native marker when
    // the source video contains embedded audio and no explicit track overrides.
    const audioTracks = [...shot.audioTracks];
    if (selection.hasNativeAudio && !audioTracks.some((at) => at.kind === "native")) {
      audioTracks.push({ kind: "native", startMs: shot.edit.inMs, endMs: shot.edit.outMs });
    }

    items.push({
      scriptEpisodeId: input.deliverable.deliverableId,
      videoTrackId: shot.groupId,
      selectedCompositeId: selection.candidateId,
      inMs: shot.edit.inMs,
      outMs: shot.edit.outMs,
      audio: { tracks: audioTracks, safeAreaMargin: shot.safeArea?.margin ?? 0 },
      shotId: shot.shotId,
      groupId: shot.groupId,
      candidateId: selection.candidateId,
      contentHash: selection.contentHash,
      requiredLayers: [...shot.requiredLayers],
      audioTracks,
      subtitleCues: shot.subtitleCues ? [...shot.subtitleCues] : [],
      overlays: shot.overlays ? [...shot.overlays] : [],
      gateRunIds: [],
    });
    cursor += durationMs;
  }

  return productionOk({
    deliverableId: deliverable.deliverableId,
    fps: deliverable.fps,
    spec: deliverable.spec,
    totalDurationMs: cursor,
    items,
    missingSelections: [],
  });
}

/**
 * Completion check against the EXPECTED deliverable set (design §30): a run
 * is complete only when every expected deliverable has a composed timeline
 * covering all its required shots/layers — not when "some" artifacts exist.
 */
export function evaluateDeliveryCompletion(input: {
  expectedDeliverableIds: readonly string[];
  composed: ReadonlyArray<{
    deliverableId: string;
    coveredShotIds: readonly string[];
    requiredLayers: readonly string[];
  }>;
  planRequiredLayers: Readonly<Record<string, readonly string[]>>;
  planShotIds: Readonly<Record<string, readonly string[]>>;
}): { complete: boolean; missingDeliverables: string[]; incompleteDeliverables: string[] } {
  const missingDeliverables = input.expectedDeliverableIds.filter(
    (id) => !input.composed.some((entry) => entry.deliverableId === id),
  );
  const incompleteDeliverables: string[] = [];
  for (const entry of input.composed) {
    if (!input.expectedDeliverableIds.includes(entry.deliverableId)) continue;
    const expectedShots = input.planShotIds[entry.deliverableId] ?? [];
    const missingShot = expectedShots.filter((shot) => !entry.coveredShotIds.includes(shot));
    const expectedLayers = input.planRequiredLayers[entry.deliverableId] ?? [];
    const missingLayer = expectedLayers.filter((layer) => !entry.requiredLayers.includes(layer));
    if (missingShot.length > 0 || missingLayer.length > 0)
      incompleteDeliverables.push(entry.deliverableId);
  }
  return {
    complete: missingDeliverables.length === 0 && incompleteDeliverables.length === 0,
    missingDeliverables,
    incompleteDeliverables,
  };
}

export function formatTimelineFrame(
  fps: RationalFps,
  timeMs: number,
): { frame: number; fps: RationalFps } {
  const frame = Math.floor((timeMs * fps.num) / (fps.den * 1000));
  return { frame, fps };
}
