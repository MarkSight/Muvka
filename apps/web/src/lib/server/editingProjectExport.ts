import { type MarkArtLandDb, materializeForProvider, mediaCandidates } from "@markartland/db";
import { eq } from "drizzle-orm";
import type { DeliveryTimelineItem, DeliveryTimelineSnapshot } from "./deliveryTimeline";
import { isMissingLocalFile } from "./storage";

/**
 * Single supported editing-project format (FCPXML 1.9 — broadly importable
 * by professional NLEs). Not made configurable: multi-format support is
 * YAGNI until a second target format has a real consumer (D-014).
 */
export const EDITING_PROJECT_FORMAT_VERSION = "fcpxml-1.9" as const;

const EDITING_PROJECT_FRAME_RATE = "30000/1001s";
const EDITING_PROJECT_TRANSITION_DEFAULT_DURATION_MS = 1000;

export interface EditingProjectMissingEntry {
  itemId: string;
  reason: string;
}

export interface EditingProjectUnmappedEntry {
  itemId: string;
  field: string;
}

export interface EditingProjectResult {
  xml: string;
  missing: EditingProjectMissingEntry[];
  unmapped: EditingProjectUnmappedEntry[];
}

export type MediaResolution = { ok: true; filePath: string } | { ok: false; reason: string };

export type MediaResolver = (item: DeliveryTimelineItem) => MediaResolution;

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function msToRationalSeconds(ms: number): string {
  return `${Math.max(0, Math.round(ms))}/1000s`;
}

/**
 * Convention for the freeform `subtitle` JSON blob (schema is
 * `Record<string, unknown>` — no fixed shape exists upstream yet): a
 * string `text` field is the caption text. Anything else present but
 * lacking a usable `text` string still produces a caption (from its JSON
 * form) rather than silently dropping the non-empty subtitle intent.
 */
function subtitleCaptionText(subtitle: Record<string, unknown>): string {
  const text = subtitle.text;
  return typeof text === "string" ? text : JSON.stringify(subtitle);
}

function transitionName(transition: Record<string, unknown>): string {
  const kind = transition.kind;
  return typeof kind === "string" && kind.trim() ? kind : "cross_dissolve";
}

function transitionDurationMs(transition: Record<string, unknown>): number {
  const durationMs = transition.durationMs;
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : EDITING_PROJECT_TRANSITION_DEFAULT_DURATION_MS;
}

interface ResolvedClip {
  item: DeliveryTimelineItem;
  filePath: string;
  offsetMs: number;
  durationMs: number;
}

function buildSpineXml(clips: ResolvedClip[], unmapped: EditingProjectUnmappedEntry[]): string {
  const parts: string[] = [];
  for (const clip of clips) {
    const { item } = clip;
    const transition = item.transition as Record<string, unknown>;
    const subtitle = item.subtitle as Record<string, unknown>;
    const overlay = item.overlay as Record<string, unknown>;

    if (Object.keys(transition).length > 0) {
      parts.push(
        `      <transition name="${escapeXmlText(transitionName(transition))}" offset="${msToRationalSeconds(clip.offsetMs)}" duration="${msToRationalSeconds(transitionDurationMs(transition))}"/>`,
      );
    }

    const captionXml =
      Object.keys(subtitle).length > 0
        ? `\n        <caption>${escapeXmlText(subtitleCaptionText(subtitle))}</caption>`
        : "";

    parts.push(
      `      <asset-clip ref="asset-${item.id}" offset="${msToRationalSeconds(clip.offsetMs)}" duration="${msToRationalSeconds(clip.durationMs)}" name="clip-${item.clipOrder}">${captionXml}\n      </asset-clip>`,
    );

    if (Object.keys(overlay).length > 0) {
      unmapped.push({ itemId: item.id, field: "overlay" });
    }
  }
  return parts.join("\n");
}

function buildResourcesXml(clips: ResolvedClip[]): string {
  const assets = clips
    .map(
      (clip) =>
        `    <asset id="asset-${clip.item.id}" name="clip-${clip.item.clipOrder}" src="${escapeXmlText(clip.filePath)}" hasVideo="1" duration="${msToRationalSeconds(clip.durationMs)}"/>`,
    )
    .join("\n");
  return `    <format id="r1" name="FFVideoFormat1080p" width="1920" height="1080" frameDuration="${EDITING_PROJECT_FRAME_RATE}"/>\n${assets}`;
}

/**
 * C-1: pure projection from a delivery timeline snapshot into a standard
 * editing-project XML file. Media resolution is injected via
 * `mediaResolver` — this function never touches the file system.
 *
 * Success/failure is signaled by `missing.length`, never `null` or a thrown
 * error: a non-empty `missing` means no `xml` was produced (C-D2/C-D3) and
 * the caller must not write any file.
 */
export function buildEditingProject(
  timelineSnapshot: DeliveryTimelineSnapshot,
  mediaResolver: MediaResolver,
): EditingProjectResult {
  if (timelineSnapshot.effectiveStatus !== "succeeded") {
    return {
      xml: "",
      missing: [{ itemId: "*", reason: "timeline_not_completed" }],
      unmapped: [],
    };
  }

  const orderedItems = [...timelineSnapshot.items].sort((a, b) => a.order - b.order);

  const missing: EditingProjectMissingEntry[] = [];
  const resolved: { item: DeliveryTimelineItem; filePath: string }[] = [];
  for (const item of orderedItems) {
    const resolution = mediaResolver(item);
    if (!resolution.ok) {
      missing.push({ itemId: item.id, reason: resolution.reason });
      continue;
    }
    resolved.push({ item, filePath: resolution.filePath });
  }

  if (missing.length > 0) {
    return { xml: "", missing, unmapped: [] };
  }

  let cursorMs = 0;
  const clips: ResolvedClip[] = resolved.map(({ item, filePath }) => {
    const durationMs = Math.max(0, item.outMs - item.inMs);
    const clip: ResolvedClip = { item, filePath, offsetMs: cursorMs, durationMs };
    cursorMs += durationMs;
    return clip;
  });

  const unmapped: EditingProjectUnmappedEntry[] = [];
  const resourcesXml = buildResourcesXml(clips);
  const spineXml = buildSpineXml(clips, unmapped);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
${resourcesXml}
  </resources>
  <library>
    <event name="MarkArtLand Export">
      <project name="${escapeXmlText(timelineSnapshot.timeline.timelineKey)}">
        <sequence format="r1" duration="${msToRationalSeconds(cursorMs)}">
          <spine>
${spineXml}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

  return { xml, missing: [], unmapped };
}

/**
 * C-D2: real `MediaResolver` backed by `media_candidates` + the local object
 * store's self-heal state. A candidate row that's missing, unselected, or
 * whose `filePath` the store's self-heal already flagged as gone (C-D2)
 * resolves to `ok: false` — callers must not write a file in that case.
 */
export function createLocalMediaResolver(db: MarkArtLandDb): MediaResolver {
  return (item: DeliveryTimelineItem): MediaResolution => {
    const candidate = db
      .select({ filePath: mediaCandidates.filePath, selected: mediaCandidates.selected })
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, item.selectedCompositeId))
      .get();

    if (!candidate) return { ok: false, reason: "media_candidate_not_found" };
    if (!candidate.selected) return { ok: false, reason: "media_candidate_not_selected" };
    if (!candidate.filePath || isMissingLocalFile(candidate.filePath)) {
      return { ok: false, reason: "media_file_missing" };
    }
    return { ok: true, filePath: materializeForProvider(candidate.filePath) };
  };
}

/**
 * Guard the write side of C-D2: callers must reject writing an editing
 * project file whenever `missing` is non-empty. Throwing here (rather than
 * letting the caller silently proceed) is the assertion helper required by
 * D-015 — it turns "forgot to check `missing`" into an immediate failure.
 */
export function assertEditingProjectWritable(result: EditingProjectResult): void {
  if (result.missing.length > 0) {
    throw new Error(
      `editing_project_export_missing_media: ${result.missing.map((entry) => entry.itemId).join(", ")}`,
    );
  }
}
