import type { CSSProperties } from "react";
import type { ViewportTier } from "./home/viewportModel";

/** Display geometry only. Generation aspect remains owned by the media domain. */
export function previewAspect(ratio: string, fallback = 16 / 9): number {
  const parts = ratio.split(":");
  if (parts.length !== 2) return fallback;
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return fallback;
  }
  const aspect = width / height;
  return aspect >= 0.1 && aspect <= 10 ? aspect : fallback;
}

/** A portrait clip may be narrow, but its card rail may never grow taller than 18rem. */
export function assetPreviewRailStyle(ratio: string): CSSProperties {
  return { width: `min(42%, ${previewAspect(ratio) * 18}rem)` };
}

/**
 * B4 / §7.4: minimum card-grid column width per collection aspect and
 * viewport tier. `desktop`/`laptop`/`tablet` all read the desktop column;
 * `mobile` reads its own column and, for the two widest aspects, also flags
 * that the grid should collapse to a single column there instead of relying
 * on a minmax() width (100% in the spec table).
 */
interface MediaGridRow {
  readonly ratio: string;
  readonly aspect: number;
  readonly desktopMinPx: number;
  readonly mobileMinPx: number;
  readonly singleColumnMobile: boolean;
}

const MEDIA_GRID_TABLE: readonly MediaGridRow[] = [
  { ratio: "9:16", aspect: 9 / 16, desktopMinPx: 168, mobileMinPx: 140, singleColumnMobile: false },
  { ratio: "3:4", aspect: 3 / 4, desktopMinPx: 184, mobileMinPx: 150, singleColumnMobile: false },
  { ratio: "1:1", aspect: 1, desktopMinPx: 200, mobileMinPx: 156, singleColumnMobile: false },
  { ratio: "4:3", aspect: 4 / 3, desktopMinPx: 232, mobileMinPx: 160, singleColumnMobile: false },
  { ratio: "16:9", aspect: 16 / 9, desktopMinPx: 264, mobileMinPx: 264, singleColumnMobile: true },
  { ratio: "21:9", aspect: 21 / 9, desktopMinPx: 320, mobileMinPx: 320, singleColumnMobile: true },
];

const MEDIA_GRID_FALLBACK_ROW: MediaGridRow = (() => {
  const row = MEDIA_GRID_TABLE.find((candidate) => candidate.ratio === "1:1");
  if (!row) {
    throw new Error("mediaPreviewLayout: MEDIA_GRID_TABLE is missing its 1:1 fallback row");
  }
  return row;
})();

/** Parses "W:H" into a positive finite aspect value, or `null` if illegal. */
function parseLegalAspect(ratio: string): number | null {
  const parts = ratio.split(":");
  if (parts.length !== 2) return null;
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return width / height;
}

/**
 * Resolves a ratio to its §7.4 table row: an exact catalog match is used
 * directly; a legal but non-catalog ratio (e.g. "2:3") maps to the catalog
 * row whose aspect value is numerically closest; an illegal/unknown ratio
 * falls back to the 1:1 row.
 */
function resolveMediaGridRow(ratio: string): MediaGridRow {
  const exact = MEDIA_GRID_TABLE.find((row) => row.ratio === ratio);
  if (exact) return exact;

  const aspect = parseLegalAspect(ratio);
  if (aspect === null) return MEDIA_GRID_FALLBACK_ROW;

  let nearest = MEDIA_GRID_FALLBACK_ROW;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const row of MEDIA_GRID_TABLE) {
    const distance = Math.abs(row.aspect - aspect);
    if (distance < nearestDistance) {
      nearest = row;
      nearestDistance = distance;
    }
  }
  return nearest;
}

export function mediaGridMinColumn(
  ratio: string,
  tier: ViewportTier,
): { minPx: number; singleColumn: boolean } {
  const row = resolveMediaGridRow(ratio);
  if (tier === "mobile") {
    return { minPx: row.mobileMinPx, singleColumn: row.singleColumnMobile };
  }
  return { minPx: row.desktopMinPx, singleColumn: false };
}

/**
 * §7.5 stage frame formula: the frame width is bounded by both the available
 * box width and the aspect-scaled box height, whichever is smaller; height
 * follows from the aspect. A non-finite or non-positive aspect falls back to
 * 16:9 (the same default as `previewAspect`). Non-positive box dimensions
 * produce a zero-size frame (nothing to lay out yet). Result is rounded to
 * whole pixels.
 */
export function stageFrameSize(
  aspect: number,
  box: { width: number; height: number },
): { width: number; height: number } {
  if (box.width <= 0 || box.height <= 0) {
    return { width: 0, height: 0 };
  }
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const width = Math.min(box.width, safeAspect * box.height);
  const height = width / safeAspect;
  return { width: Math.round(width), height: Math.round(height) };
}
