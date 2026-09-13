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
