/*
 * View-preference parsing and old-blob-safe merging for the canvas layout
 * blob. Pure functions only (D-028): no React, no InfiniteCanvas, no query
 * layer — this module never calls `@/lib/api` itself.
 */

import {
  type CanvasViewMode,
  DEFAULT_INSPECTOR_WIDTH,
  INSPECTOR_WIDTH_RANGE,
  type WaterfallDensity,
} from "./canvasViewModel";

export interface CanvasViewPrefs {
  mode: CanvasViewMode;
  density: WaterfallDensity;
  inspectorWidth: number;
}

export const DEFAULT_VIEW_PREFS: CanvasViewPrefs = {
  mode: "waterfall",
  density: "comfortable",
  inspectorWidth: DEFAULT_INSPECTOR_WIDTH,
};

const VALID_MODES: readonly CanvasViewMode[] = ["waterfall", "graph"];
const VALID_DENSITIES: readonly WaterfallDensity[] = ["compact", "comfortable", "spacious"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInspectorWidth(value: unknown): number {
  const [min, max] = INSPECTOR_WIDTH_RANGE;
  const numeric =
    typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_INSPECTOR_WIDTH;
  return Math.min(max, Math.max(min, numeric));
}

/**
 * Parses the `view` sub-object out of a layout blob. Every field falls back
 * to its default independently and this never throws — an old blob missing
 * `view` entirely, `view` being the wrong type, or any individual field being
 * malformed (L1-d: unknown `mode` string) all resolve to safe defaults.
 */
export function parseViewPrefs(blob: unknown): CanvasViewPrefs {
  const view = isRecord(blob) && isRecord(blob.view) ? blob.view : undefined;
  const mode =
    view && typeof view.mode === "string" && (VALID_MODES as string[]).includes(view.mode)
      ? (view.mode as CanvasViewMode)
      : DEFAULT_VIEW_PREFS.mode;
  const density =
    view && typeof view.density === "string" && (VALID_DENSITIES as string[]).includes(view.density)
      ? (view.density as WaterfallDensity)
      : DEFAULT_VIEW_PREFS.density;
  const inspectorWidth = clampInspectorWidth(view?.inspectorWidth);
  return { mode, density, inspectorWidth };
}

/**
 * Shallow-merges `patch` onto `base`, the sole owner of old-data
 * compatibility (D-021): any key `patch` does not mention is preserved
 * unchanged, including fields written by a newer client version this build
 * doesn't know about. `positions` is merged key-by-key (not replaced
 * wholesale) so two concurrent drags never erase each other's node.
 * `base` being a non-object is treated as `{}`.
 */
export function mergeLayoutBlob(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const safeBase = isRecord(base) ? base : {};
  const merged: Record<string, unknown> = { ...safeBase };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "positions" && isRecord(value)) {
      const basePositions = isRecord(safeBase.positions) ? safeBase.positions : {};
      merged.positions = { ...basePositions, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}
