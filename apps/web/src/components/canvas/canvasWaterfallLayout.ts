/*
 * Column resolution, cluster-level masonry placement, and viewport windowing
 * for the waterfall view. Pure functions only (D-028): no React, no
 * InfiniteCanvas, no query layer. O(n) — no per-edge nested loop over items.
 */

import {
  COLUMN_GAP_BY_DENSITY,
  COLUMN_WIDTH_BY_DENSITY,
  MIN_COLUMN_WIDTH,
  type WaterfallDensity,
  type WaterfallEdgeInput,
} from "./canvasViewModel";
import type { WaterfallGroup } from "./canvasWaterfallGrouping";

export interface WaterfallLayoutInput {
  groups: WaterfallGroup[];
  /** > 0 expected; <= 0 (unmeasured first frame) falls back without throwing */
  containerWidth: number;
  density: WaterfallDensity;
  /** height/width ratio for an item id; must return a finite positive number */
  ratioOf: (itemId: string) => number;
  headerHeight: number;
  /** non-media chrome height added under the media block */
  chromeHeight: number;
}

export interface WaterfallPlacedItem {
  id: string;
  x: number;
  /** relative to the section's content area (excludes the header) */
  y: number;
  width: number;
  height: number;
}

export interface WaterfallSection {
  key: number;
  /** relative to the scroll container's top */
  top: number;
  /** header + content height */
  height: number;
  items: WaterfallPlacedItem[];
}

export interface WaterfallLayoutResult {
  columns: number;
  columnWidth: number;
  totalHeight: number;
  sections: WaterfallSection[];
}

const FALLBACK_RATIO = 9 / 16;

function sanitizeRatio(ratio: number): number {
  return Number.isFinite(ratio) && ratio > 0 ? ratio : FALLBACK_RATIO;
}

function resolveColumns(
  containerWidth: number,
  density: WaterfallDensity,
): { columns: number; columnWidth: number } {
  if (containerWidth <= 0) return { columns: 1, columnWidth: MIN_COLUMN_WIDTH };
  const baseColumnWidth = COLUMN_WIDTH_BY_DENSITY[density];
  const gap = COLUMN_GAP_BY_DENSITY[density];
  if (containerWidth < baseColumnWidth) {
    return { columns: 1, columnWidth: Math.max(MIN_COLUMN_WIDTH, containerWidth) };
  }
  const columns = Math.max(1, Math.floor((containerWidth + gap) / (baseColumnWidth + gap)));
  return { columns, columnWidth: baseColumnWidth };
}

/**
 * Places every group's clusters into the shortest column (ties broken by the
 * smallest column index — deterministic, not dependent on iteration order).
 * Column heights reset at each section boundary; sections stack vertically.
 */
export function layoutWaterfall(input: WaterfallLayoutInput): WaterfallLayoutResult {
  const { columns, columnWidth } = resolveColumns(input.containerWidth, input.density);
  const gap = COLUMN_GAP_BY_DENSITY[input.density];
  const sections: WaterfallSection[] = [];
  let cursorTop = 0;

  for (const group of input.groups) {
    const columnHeights = new Array<number>(columns).fill(0);
    const placed: WaterfallPlacedItem[] = [];
    const itemById = new Map(group.items.map((item) => [item.id, item]));

    for (const cluster of group.clusters) {
      let columnIndex = 0;
      for (let c = 1; c < columns; c++) {
        if ((columnHeights[c] ?? 0) < (columnHeights[columnIndex] ?? 0)) columnIndex = c;
      }
      let y = columnHeights[columnIndex] ?? 0;
      const x = columnIndex * (columnWidth + gap);
      for (const itemId of cluster) {
        if (!itemById.has(itemId)) continue;
        const ratio = sanitizeRatio(input.ratioOf(itemId));
        const height = Math.round(columnWidth * ratio) + input.chromeHeight;
        placed.push({ id: itemId, x, y, width: columnWidth, height });
        y += height + gap;
      }
      columnHeights[columnIndex] = y;
    }

    const contentHeight = Math.max(0, ...columnHeights);
    const sectionHeight = input.headerHeight + contentHeight;
    sections.push({ key: group.key, top: cursorTop, height: sectionHeight, items: placed });
    cursorTop += sectionHeight;
  }

  return { columns, columnWidth, totalHeight: cursorTop, sections };
}

/**
 * Section-level windowing (L10): a section is either fully rendered (all its
 * placed items) or skipped, based on whether its [top, top+height] box
 * intersects the scroll-position ± overscan window. Skipped sections still
 * contribute to `totalHeight` via layoutWaterfall, keeping scrollbar length
 * stable. Pure — does not read the DOM.
 */
export function sliceVisible(
  result: WaterfallLayoutResult,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): { sections: WaterfallSection[]; visibleItemIds: Set<string> } {
  const windowTop = scrollTop - overscan;
  const windowBottom = scrollTop + viewportHeight + overscan;
  const sections: WaterfallSection[] = [];
  const visibleItemIds = new Set<string>();
  for (const section of result.sections) {
    const sectionBottom = section.top + section.height;
    if (sectionBottom < windowTop || section.top > windowBottom) continue;
    sections.push(section);
    for (const item of section.items) visibleItemIds.add(item.id);
  }
  return { sections, visibleItemIds };
}

/**
 * Returns only the edges whose endpoint bounding box intersects the overscan
 * window, using a single global item-position index (no per-edge item scan —
 * O(items + edges), never O(items * edges)). Edges with a missing endpoint
 * (item not placed) are dropped.
 */
export function sliceVisibleEdges(
  result: WaterfallLayoutResult,
  edges: WaterfallEdgeInput[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): WaterfallEdgeInput[] {
  const windowTop = scrollTop - overscan;
  const windowBottom = scrollTop + viewportHeight + overscan;
  const bounds = new Map<string, { top: number; bottom: number }>();
  for (const section of result.sections) {
    for (const item of section.items) {
      const top = section.top + item.y;
      bounds.set(item.id, { top, bottom: top + item.height });
    }
  }
  const visible: WaterfallEdgeInput[] = [];
  for (const edge of edges) {
    const from = bounds.get(edge.from);
    const to = bounds.get(edge.to);
    if (!from || !to) continue;
    const top = Math.min(from.top, to.top);
    const bottom = Math.max(from.bottom, to.bottom);
    if (bottom < windowTop || top > windowBottom) continue;
    visible.push(edge);
  }
  return visible;
}
