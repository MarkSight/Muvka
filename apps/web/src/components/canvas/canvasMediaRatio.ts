/*
 * Media intrinsic-ratio learning, anti-jitter threshold, and capacity pruning
 * for the waterfall view. Pure judgments only (D-028): no React, no DOM
 * listeners, no batching scheduler — that lives in CanvasWaterfallView.tsx.
 */

import { RATIO_REFLOW_THRESHOLD } from "./canvasViewModel";

export { RATIO_REFLOW_THRESHOLD };

/**
 * Normalizes a learned width/height pair into a height/width ratio, rounded
 * to 4 decimal places. Returns null for any non-positive, NaN, or infinite
 * input (never throws).
 */
export function normalizeRatio(width: number, height: number): number | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (!(width > 0) || !(height > 0)) return null;
  const ratio = height / width;
  if (!Number.isFinite(ratio) || !(ratio > 0)) return null;
  return Math.round(ratio * 10000) / 10000;
}

/**
 * Anti-jitter gate: a newly learned ratio is only adopted (triggering a
 * reflow) when it differs from the ratio currently in use by at least
 * RATIO_REFLOW_THRESHOLD (relative difference).
 */
export function shouldAdoptRatio(current: number, learned: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(learned)) return false;
  if (!(current > 0) || !(learned > 0)) return false;
  const relativeDiff = Math.abs(learned - current) / current;
  return relativeDiff >= RATIO_REFLOW_THRESHOLD;
}

/**
 * Keeps the persisted ratio table bounded to the node set currently in use,
 * so its size converges with the episode's real data instead of growing
 * without bound across sessions.
 */
export function pruneRatios(
  stored: Record<string, number>,
  liveKeys: string[],
): Record<string, number> {
  const live = new Set(liveKeys);
  const pruned: Record<string, number> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (live.has(key)) pruned[key] = value;
  }
  return pruned;
}

/**
 * Builds the `ratioOf` resolver layoutWaterfall needs: prefer an already
 * learned ratio, falling back to the item's placeholder ratio.
 */
export function ratioResolver(
  stored: Record<string, number>,
  placeholderOf: (itemId: string) => number,
): (itemId: string) => number {
  return (itemId: string) => {
    const learned = stored[itemId];
    return typeof learned === "number" && learned > 0 ? learned : placeholderOf(itemId);
  };
}
