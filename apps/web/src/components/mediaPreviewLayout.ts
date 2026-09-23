import type { CSSProperties } from "react";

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
