"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CanvasCard,
  type CanvasCardButtonState,
  type CanvasCardData,
  type CanvasCardHighlight,
} from "./CanvasCard";
import { CanvasSceneNav } from "./CanvasSceneNav";
import { normalizeRatio, shouldAdoptRatio } from "./canvasMediaRatio";
import { relationHighlight } from "./canvasRelationHighlight";
import {
  CARD_CHROME_HEIGHT,
  EDGE_DIM_OPACITY,
  SECTION_HEADER_HEIGHT,
  WATERFALL_OVERSCAN_SCREENS,
  type WaterfallDensity,
  type WaterfallEdgeInput,
} from "./canvasViewModel";
import type { WaterfallGroup } from "./canvasWaterfallGrouping";
import { layoutWaterfall, sliceVisible, sliceVisibleEdges } from "./canvasWaterfallLayout";

/*
 * Waterfall view assembly: scroll container, sticky section headers,
 * windowed cards/edges, and per-frame-batched media-ratio learning. Holds no
 * business data or mutations itself (all via props/callbacks, D-030); layout
 * only recomputes when groups/width/density/ratio table change — scrolling
 * never triggers a re-layout, only a re-slice.
 */

export interface CanvasWaterfallViewProps {
  projectId: string;
  groups: WaterfallGroup[];
  edges: WaterfallEdgeInput[];
  density: WaterfallDensity;
  /** total item count before filtering — disambiguates "no nodes" from "filtered to empty" */
  totalItemCount: number;
  hasActiveFilter: boolean;
  onClearFilters: () => void;
  cardDataOf: (id: string) => CanvasCardData | undefined;
  primaryOf: (id: string) => CanvasCardButtonState;
  /** src-keyed learned ratios, as persisted in the layout blob */
  mediaRatios: Record<string, number>;
  srcOf: (id: string) => string | null;
  placeholderRatioOf: (id: string) => number;
  onRatiosLearned: (patch: Record<string, number>) => void;
  selected: Set<string>;
  hoveredId: string | null;
  onHoverChange: (id: string | null) => void;
  onSelect: (
    id: string,
    modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  ) => void;
  onOpenLightbox: (id: string) => void;
  onPrimaryAction: (id: string) => void;
  onPreview: (id: string) => void;
  onGeneratePrompt: (id: string) => void;
  onConnect: (id: string) => void;
  onDelete: (id: string) => void;
}

function sceneLabel(key: number, unassignedLabel: string): string {
  return key === -1 ? unassignedLabel : `#${key}`;
}

export function CanvasWaterfallView({
  projectId,
  groups,
  edges,
  density,
  totalItemCount,
  hasActiveFilter,
  onClearFilters,
  cardDataOf,
  primaryOf,
  mediaRatios,
  srcOf,
  placeholderRatioOf,
  onRatiosLearned,
  selected,
  hoveredId,
  onHoverChange,
  onSelect,
  onOpenLightbox,
  onPrimaryAction,
  onPreview,
  onGeneratePrompt,
  onConnect,
  onDelete,
}: CanvasWaterfallViewProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  // Locally adopted ratio overrides, applied optimistically ahead of the
  // round trip through the persistence writer (which owns `mediaRatios`).
  const [learnedOverrides, setLearnedOverrides] = useState<Record<string, number>>({});
  const pendingBatchRef = useRef<Record<string, number>>({});
  const frameRef = useRef(0);

  // Measure synchronously on mount so the first layout never sees width=0,
  // which would collapse to a single column (D-021 column budget).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    setViewportHeight(el.clientHeight);
  }, []);

  // ResizeObserver handles subsequent container-size changes (resize, zoom, etc.)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      setContainerWidth(entry.contentRect.width);
      setViewportHeight(entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const effectiveRatios = useMemo(
    () => ({ ...mediaRatios, ...learnedOverrides }),
    [mediaRatios, learnedOverrides],
  );

  const ratioOf = useCallback(
    (itemId: string) => {
      const src = srcOf(itemId);
      const learned = src ? effectiveRatios[src] : undefined;
      return typeof learned === "number" && learned > 0 ? learned : placeholderRatioOf(itemId);
    },
    [effectiveRatios, srcOf, placeholderRatioOf],
  );

  const layout = useMemo(
    () =>
      layoutWaterfall({
        groups,
        containerWidth,
        density,
        ratioOf,
        headerHeight: SECTION_HEADER_HEIGHT,
        chromeHeight: CARD_CHROME_HEIGHT,
      }),
    // ratioOf changes whenever the ratio table changes, which is exactly the
    // dependency we want a reflow on (D-009) — scrolling never touches it.
    [groups, containerWidth, density, ratioOf],
  );

  const overscan = WATERFALL_OVERSCAN_SCREENS * Math.max(viewportHeight, 1);
  const { sections: visibleSections, visibleItemIds } = useMemo(
    () => sliceVisible(layout, scrollTop, viewportHeight, overscan),
    [layout, scrollTop, viewportHeight, overscan],
  );
  const visibleEdges = useMemo(
    () => sliceVisibleEdges(layout, edges, scrollTop, viewportHeight, overscan),
    [layout, edges, scrollTop, viewportHeight, overscan],
  );
  // Absolute (scroll-container-relative) anchor point for each placed item,
  // used to draw edge endpoints — the SVG layer shares the same coordinate
  // space as the scrolled content, not the viewport.
  const anchorOf = useMemo(() => {
    const anchors = new Map<string, { x: number; y: number }>();
    for (const section of layout.sections) {
      for (const placedItem of section.items) {
        anchors.set(placedItem.id, {
          x: placedItem.x + placedItem.width / 2,
          y: section.top + SECTION_HEADER_HEIGHT + placedItem.y + placedItem.height / 2,
        });
      }
    }
    return anchors;
  }, [layout.sections]);

  const focusIds = useMemo(() => {
    if (selected.size > 0) return [...selected];
    return hoveredId ? [hoveredId] : [];
  }, [selected, hoveredId]);
  const highlight = useMemo(() => relationHighlight(edges, focusIds), [edges, focusIds]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      setScrollTop(el.scrollTop);
    });
  }, []);

  const activeSectionKey = useMemo(() => {
    let active: number | null = null;
    for (const section of layout.sections) {
      if (section.top <= scrollTop + 1) active = section.key;
    }
    return active ?? layout.sections[0]?.key ?? null;
  }, [layout.sections, scrollTop]);

  const jumpTo = useCallback(
    (sectionKey: number) => {
      const el = scrollRef.current;
      const section = layout.sections.find((candidate) => candidate.key === sectionKey);
      if (el && section) el.scrollTo({ top: section.top, behavior: "smooth" });
    },
    [layout.sections],
  );

  const reportNaturalSize = useCallback(
    (itemId: string, width: number, height: number) => {
      const src = srcOf(itemId);
      if (!src) return;
      const learned = normalizeRatio(width, height);
      if (learned == null) return;
      const current = effectiveRatios[src] ?? placeholderRatioOf(itemId);
      if (!shouldAdoptRatio(current, learned)) return;
      pendingBatchRef.current[src] = learned;
      requestAnimationFrame(() => {
        const batch = pendingBatchRef.current;
        if (Object.keys(batch).length === 0) return;
        pendingBatchRef.current = {};
        setLearnedOverrides((prev) => ({ ...prev, ...batch }));
        onRatiosLearned(batch);
      });
    },
    [srcOf, effectiveRatios, placeholderRatioOf, onRatiosLearned],
  );

  const navItems = layout.sections.map((section) => ({
    key: section.key,
    label: sceneLabel(section.key, t.canvasUngroupedScene),
    count: groups.find((group) => group.key === section.key)?.items.length ?? 0,
  }));

  if (totalItemCount === 0) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        <p className="px-6 text-center text-sm text-zinc-500">{t.canvasEmpty}</p>
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2">
        <p className="px-6 text-center text-sm text-zinc-500">{t.canvasNoMatchingCards}</p>
        {hasActiveFilter && (
          <button type="button" className="btn-ghost px-2 py-1 text-xs" onClick={onClearFilters}>
            {t.canvasClearFilters}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden">
      <CanvasSceneNav items={navItems} activeKey={activeSectionKey} onJump={jumpTo} />
      <div
        ref={scrollRef}
        data-testid="canvas-waterfall-scroll"
        className="relative h-full flex-1 overflow-y-auto overflow-x-hidden"
        onScroll={onScroll}
      >
        <div className="relative" style={{ height: layout.totalHeight }}>
          <svg
            className="pointer-events-none absolute left-0 top-0 h-full w-full overflow-visible"
            aria-hidden="true"
          >
            {visibleEdges.map((edge) => {
              const from = anchorOf.get(edge.from);
              const to = anchorOf.get(edge.to);
              if (!from || !to) return null;
              const edgeId = `${edge.from}->${edge.to}`;
              const isHighlighted = highlight.edges.has(edgeId);
              return (
                <line
                  key={edgeId}
                  data-testid="canvas-waterfall-edge"
                  data-highlighted={isHighlighted}
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  className={isHighlighted ? "stroke-accent" : "stroke-zinc-600"}
                  strokeOpacity={isHighlighted ? 0.9 : EDGE_DIM_OPACITY}
                  strokeWidth={1.5}
                />
              );
            })}
          </svg>
          {visibleSections.map((section) => (
            <section
              key={section.key}
              data-testid="canvas-waterfall-section"
              data-section-key={section.key}
              className="absolute left-0 w-full"
              style={{ top: section.top, height: section.height }}
            >
              <div
                data-testid="canvas-waterfall-section-header"
                className="sticky top-0 z-10 bg-panel/95 px-2 py-1.5 text-xs font-medium text-zinc-300 backdrop-blur-sm"
                style={{ height: SECTION_HEADER_HEIGHT }}
              >
                {sceneLabel(section.key, t.canvasUngroupedScene)}
              </div>
              <div className="relative" style={{ height: section.height - SECTION_HEADER_HEIGHT }}>
                {section.items.map((placed) => {
                  if (!visibleItemIds.has(placed.id)) return null;
                  const item = cardDataOf(placed.id);
                  if (!item) return null;
                  const isSelected = selected.has(placed.id);
                  const cardHighlight: CanvasCardHighlight = highlight.upstream.has(placed.id)
                    ? "upstream"
                    : highlight.downstream.has(placed.id)
                      ? "downstream"
                      : "none";
                  return (
                    <div
                      key={placed.id}
                      className="absolute"
                      style={{ left: placed.x, top: placed.y }}
                      onMouseEnter={() => onHoverChange(placed.id)}
                      onMouseLeave={() => onHoverChange(null)}
                    >
                      <CanvasCard
                        projectId={projectId}
                        item={item}
                        width={placed.width}
                        selected={isSelected}
                        highlight={cardHighlight}
                        primary={primaryOf(placed.id)}
                        onSelect={(modifiers) => onSelect(placed.id, modifiers)}
                        onOpenLightbox={() => onOpenLightbox(placed.id)}
                        onPrimaryAction={() => onPrimaryAction(placed.id)}
                        onPreview={() => onPreview(placed.id)}
                        onGeneratePrompt={() => onGeneratePrompt(placed.id)}
                        onConnect={() => onConnect(placed.id)}
                        onDelete={() => onDelete(placed.id)}
                        onNaturalSize={(width, height) =>
                          reportNaturalSize(placed.id, width, height)
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
