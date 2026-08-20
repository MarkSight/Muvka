/*
 * Waterfall view contract + projection.
 *
 * Module boundary (D-028, hard constraint): this file and every downstream
 * waterfall module (canvasWaterfallGrouping.ts, canvasWaterfallLayout.ts,
 * canvasMediaRatio.ts, canvasViewPreferences.ts, canvasRelationHighlight.ts)
 * must NOT import React, must NOT import InfiniteCanvas.tsx, and must NOT
 * import any `@/lib/api` or query-layer module. They only accept the plain
 * data shapes defined here. Violating this is a design deviation.
 */

import { assetSheetAspectForType } from "@markartland/shared/projectOptions";

export type CanvasViewMode = "waterfall" | "graph";

export type WaterfallDensity = "compact" | "comfortable" | "spacious";

export type WaterfallItemKind = "asset" | "derived" | "storyboard" | "track";

/** Sentinel scene key for items that could not be attributed to any scene. */
export const UNGROUPED_SCENE = -1;

/** Card width per density tier (px). */
export const COLUMN_WIDTH_BY_DENSITY: Record<WaterfallDensity, number> = {
  compact: 240,
  comfortable: 300,
  spacious: 360,
};

/** Gap between columns per density tier (px). */
export const COLUMN_GAP_BY_DENSITY: Record<WaterfallDensity, number> = {
  compact: 12,
  comfortable: 16,
  spacious: 20,
};

/** Narrowest a single column is ever allowed to shrink to (px). */
export const MIN_COLUMN_WIDTH = 200;

/** Overscan window, expressed in multiples of the viewport height. */
export const WATERFALL_OVERSCAN_SCREENS = 1.5;

/** Opacity applied to non-highlighted edges in both views. */
export const EDGE_DIM_OPACITY = 0.25;

/** Default / clamp range for the resizable inspector panel width (px). */
export const DEFAULT_INSPECTOR_WIDTH = 320;
export const INSPECTOR_WIDTH_RANGE: readonly [number, number] = [280, 640];

/** Non-media chrome height added to a card's media height (px). */
export const CARD_CHROME_HEIGHT = 64;

/** Height of a sticky section (scene) header (px). */
export const SECTION_HEADER_HEIGHT = 32;

/** Relative-difference threshold below which a re-learned media ratio is
 *  ignored (anti-jitter). Owned here so both canvasMediaRatio.ts and the
 *  design doc reference a single constant. */
export const RATIO_REFLOW_THRESHOLD = 0.02;

export interface WaterfallItemInput {
  /** `${prefix}:${refId}`, same id space as InfiniteCanvas's CanvasNode.id */
  id: string;
  kind: WaterfallItemKind;
  /** only present for kind === "derived" */
  baseAssetId?: string;
  /** only present for kind === "storyboard" */
  sceneNo?: number;
  /** present for storyboard / track (production order) */
  order?: number;
  /** stable sort key; projection fills 0 when the source is missing it */
  createdAt: number;
  /** normalized (lowercased, trimmed) name+title+subtitle+prompt, space-joined */
  searchText: string;
  /** height/width ratio used before a real media ratio has been learned; always > 0 */
  placeholderRatio: number;
}

export type EdgeKind = "storyboard_asset" | "track_storyboard" | "asset_variation";

export interface WaterfallEdgeInput {
  from: string;
  to: string;
  kind: EdgeKind;
}

/**
 * Minimal read-only shape a CanvasNode must satisfy to be projected. Kept
 * local (instead of importing InfiniteCanvas's CanvasNode type) so this
 * module never depends on InfiniteCanvas.tsx — InfiniteCanvas.tsx structurally
 * satisfies this interface at the call site.
 */
export interface CanvasNodeProjectionSource {
  id: string;
  kind: WaterfallItemKind;
  baseAssetId?: string;
  sceneNo?: number;
  order?: number;
  createdAt?: number;
  name?: string;
  title?: string;
  subtitle?: string;
  prompt?: string;
  /** only meaningful for kind === "asset"; drives the sheet-aspect fallback */
  assetType?: string;
}

const FALLBACK_PLACEHOLDER_RATIO = 9 / 16;

function normalizeSearchText(node: CanvasNodeProjectionSource): string {
  return [node.name, node.title, node.subtitle, node.prompt]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter((part) => part.length > 0)
    .join(" ")
    .toLowerCase();
}

/**
 * Mirrors InfiniteCanvas's local `nodePreviewRatio`: assets (excluding clip /
 * audio) and derived assets use the sheet aspect for their type; everything
 * else (storyboard, track, clip/audio assets) uses the project ratio.
 * Duplicated intentionally rather than imported, since InfiniteCanvas.tsx may
 * not be imported here (D-028).
 */
function nodePreviewRatioString(node: CanvasNodeProjectionSource, projectRatio: string): string {
  if (node.kind === "asset" && node.assetType !== "clip" && node.assetType !== "audio")
    return assetSheetAspectForType(node.assetType);
  if (node.kind === "derived") return assetSheetAspectForType(null);
  return projectRatio;
}

function resolvePlaceholderRatio(ratioString: string): number {
  const [w, h] = ratioString.split(":").map(Number);
  if (!w || !h || !(w > 0) || !(h > 0)) return FALLBACK_PLACEHOLDER_RATIO;
  const ratio = h / w;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : FALLBACK_PLACEHOLDER_RATIO;
}

/**
 * Projects live CanvasNode rows into the waterfall's plain item contract.
 * Pure, side-effect free, and idempotent — always returns an array, never
 * throws on malformed input.
 */
export function projectWaterfallItems<T extends CanvasNodeProjectionSource>(
  nodes: T[],
  projectRatio: string,
): WaterfallItemInput[] {
  const seen = new Set<string>();
  const items: WaterfallItemInput[] = [];
  for (const node of nodes ?? []) {
    if (!node || typeof node.id !== "string") continue;
    if (seen.has(node.id)) {
      if (process.env.NODE_ENV !== "production") {
        console.warn(`[canvasViewModel] duplicate waterfall item id ignored: ${node.id}`);
      }
      continue;
    }
    seen.add(node.id);
    items.push({
      id: node.id,
      kind: node.kind,
      baseAssetId: node.baseAssetId,
      sceneNo: node.sceneNo,
      order: node.order,
      createdAt:
        typeof node.createdAt === "number" && Number.isFinite(node.createdAt) ? node.createdAt : 0,
      searchText: normalizeSearchText(node),
      placeholderRatio: resolvePlaceholderRatio(nodePreviewRatioString(node, projectRatio)),
    });
  }
  return items;
}
