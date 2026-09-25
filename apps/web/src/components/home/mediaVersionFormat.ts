/**
 * Media version display formatters (首页会话式生成与项目选择 D-014/D-010,
 * T-E06-F06-036 / T-E06-F08-038).
 *
 * Pure, locale-neutral technical-metadata formatting shared by the asset
 * picker cards and the asset inspector metadata section. Values mirror the
 * `MediaVersionSummaryDto` fields (opaque ids + technical metadata only —
 * no physical paths, no provider URLs). Null-safe: missing dimensions or
 * duration simply drop the corresponding fragment instead of rendering "null".
 */

import { DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";

/** `12500 → "12.5s"`, `5000 → "5s"`; null/absent duration returns null. */
export function formatDurationMs(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return null;
  const seconds = durationMs / 1000;
  const rounded = Math.round(seconds * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}s`;
}

/** `1024 × 1024 → "1024x1024"`; only rendered when both sides exist. */
export function formatDimensions(
  width: number | null | undefined,
  height: number | null | undefined,
): string | null {
  if (
    width === null ||
    width === undefined ||
    height === null ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return `${width}x${height}`;
}

/** Human byte size: B / KB / MB / GB with one decimal from KB up. */
export function formatByteLength(byteLength: number | null | undefined): string | null {
  if (byteLength === null || byteLength === undefined || !Number.isFinite(byteLength)) return null;
  if (byteLength < 1024) return `${byteLength} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = byteLength;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${Math.round(value * 10) / 10} ${units[unitIndex]}`;
}

/** UTC `YYYY-MM-DD` stamp (same convention as the scope shelf dates). */
export function formatVersionDate(createdAt: number | null | undefined): string | null {
  if (createdAt === null || createdAt === undefined || !Number.isFinite(createdAt)) return null;
  return new Date(createdAt).toISOString().slice(0, 10);
}

/**
 * The one-line "duration OR dimensions" summary for a card: video/audio show
 * their duration, images show pixel dimensions. Returns null when the version
 * carries neither (the card then shows only the media kind).
 */
export function formatMediaExtent(item: {
  mediaKind: string;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}): string | null {
  if (item.mediaKind === "image") return formatDimensions(item.width, item.height);
  return formatDurationMs(item.durationMs) ?? formatDimensions(item.width, item.height);
}

/**
 * Frame ratio for a candidate preview (F-016): the version's own pixel size as
 * `w:h` when both sides are known. Before that exists — 2026-09-25: every
 * in-progress candidate hits exactly this path, since `width`/`height` only
 * populate once a media version row does — fall back to the aspect the user
 * actually requested (frozen on the recipe) rather than a fixed default, so a
 * landscape request doesn't preview as portrait while it's still generating.
 * `"adaptive"` (the model picks) and anything unparseable count as unknown.
 */
export function mediaRatioForOutput(
  output: { width: number | null; height: number | null },
  requestedAspect?: string | null,
): string {
  const { width, height } = output;
  if (width && height && Number.isFinite(width) && Number.isFinite(height)) {
    if (width > 0 && height > 0) return `${width}:${height}`;
  }
  if (requestedAspect && requestedAspect !== "adaptive" && parseAspectValue(requestedAspect)) {
    return requestedAspect;
  }
  return DEFAULT_VIDEO_RATIO;
}

/** `"16:9" → 16/9`; anything malformed/non-positive returns null. */
function parseAspectValue(aspect: string): number | null {
  const [wStr, hStr] = aspect.split(":");
  const w = Number(wStr);
  const h = Number(hStr);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return w / h;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * `w:h` aspect-ratio label for the candidate's technical-metadata badge row
 * (2026-09-25): the actual pixel size, reduced to lowest terms (e.g.
 * `1920x1080 → "16:9"`), once a media version exists; before that, the
 * aspect the user actually requested (frozen on the recipe) so the badge
 * still reads correctly while the candidate is still generating. `null` when
 * neither is known, so the caller can simply omit the badge.
 */
export function formatAspectRatioLabel(
  width: number | null | undefined,
  height: number | null | undefined,
  requestedAspect?: string | null,
): string | null {
  if (
    width &&
    height &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const w = Math.round(width);
    const h = Math.round(height);
    const divisor = gcd(w, h);
    if (divisor > 0) return `${w / divisor}:${h / divisor}`;
  }
  if (requestedAspect && requestedAspect !== "adaptive" && parseAspectValue(requestedAspect)) {
    return requestedAspect;
  }
  return null;
}

/**
 * Candidate frame box ratio (2026-09-24 letterbox fix): the timeline grid
 * always crops to one of two fixed boxes — 4:3 landscape or 3:4 portrait —
 * instead of the media's exact pixel ratio, so every card in the grid reads
 * as one of two predictable shapes rather than a black-bar-padded odd size.
 *
 * 2026-09-25: width/height are only known once a media version row exists —
 * never true for an in-progress candidate — so this used to always default to
 * portrait regardless of what the user actually requested (a 16:9 request
 * previewed as a 3:4 box while generating). `requestedAspect` (the recipe's
 * frozen `output.video.aspect` / `output.image.aspect`) is the orientation
 * signal available before any pixel exists, and now wins over the hardcoded
 * default; `"adaptive"` still falls through to it since no fixed shape is
 * promised.
 */
export function frameOrientationRatio(
  width: number | null | undefined,
  height: number | null | undefined,
  requestedAspect?: string | null,
): "4:3" | "3:4" {
  if (
    width &&
    height &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return width >= height ? "4:3" : "3:4";
  }
  if (requestedAspect && requestedAspect !== "adaptive") {
    const ratio = parseAspectValue(requestedAspect);
    if (ratio !== null) return ratio >= 1 ? "4:3" : "3:4";
  }
  return "3:4";
}
