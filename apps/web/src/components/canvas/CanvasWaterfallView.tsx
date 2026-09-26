"use client";

/**
 * 瀑布视图的装配层 owner：滚动容器、sticky 场次头、窗口化的卡片与关系连线、每帧批处理的媒体比例学习。
 *
 * 渲染的状态集合：只有两个显式早返回——条目总数为 0 时是「还没有节点」空态，
 * 有节点但被筛空时是「没有匹配卡片」空态（带清除筛选按钮）；没有 loading/error 分支，因为数据与
 * 失败提示由 `InfiniteCanvas` 的查询与操作消息条承担，本组件只收到已就绪的 `groups`。
 * 数据来源：全部经 props 注入（`cardDataOf`/`primaryOf`/`srcOf` 等 typed callback），本组件不持有
 * mutation、不 import `@/lib/api`，与 `CanvasCard` 等同批新组件保持同一口径。
 * 性能：布局只在 groups/容器宽度/密度/比例表变化时重算；滚动只重跑窗口切片，不重排队列。
 *
 * @see docs/designs/2026-08-12-无限画布瀑布视图.md（L5 比例学习、L6 关系高亮、L10 窗口化）
 */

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

/** 瀑布视图的全部输入：数据（groups/edges）、偏好（density）、选择态与 typed 回调。 */
export interface CanvasWaterfallViewProps {
  projectId: string;
  /** 已归组排序的条目；已应用当前筛选，空数组表示筛空 */
  groups: WaterfallGroup[];
  /** 画布边，仅用于画关系线；端点不在视图内的边会被窗口切片丢掉 */
  edges: WaterfallEdgeInput[];
  density: WaterfallDensity;
  /** 筛选前的条目总数——用来区分「没有节点」与「被筛空」 */
  totalItemCount: number;
  hasActiveFilter: boolean;
  onClearFilters: () => void;
  cardDataOf: (id: string) => CanvasCardData | undefined;
  primaryOf: (id: string) => CanvasCardButtonState;
  /** 按媒体 src 记的已学比例，与布局 blob 里持久化的那份同形 */
  mediaRatios: Record<string, number>;
  /** 取卡片媒体的 src；null 表示还没生成产物，卡片走占位比例 */
  srcOf: (id: string) => string | null;
  placeholderRatioOf: (id: string) => number;
  /** 本帧学到的比例（src → 高宽比），由调用方合并并持久化 */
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

/** 场次头与导航的标签：`UNGROUPED_SCENE`（-1）用字典里的「未归入场次」，其余写成 `#<场次号>`。 */
function sceneLabel(key: number, unassignedLabel: string): string {
  return key === -1 ? unassignedLabel : `#${key}`;
}

/**
 * 瀑布视图的渲染入口。受控组件：选择、悬停、筛选、比例学习结果都交给父组件，
 * 只有「已学比例」在本地乐观生效一份，等持久化往返完成后再以 props 为准。
 */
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
  // 本地先采纳的比例，乐观生效：真值要走持久化写入器往返一圈，期间用户已经能看到正确的画框。
  const [learnedOverrides, setLearnedOverrides] = useState<Record<string, number>>({});
  /** 本帧待上报的比例，按 src 去重；同一帧里同一 src 的重复上报只留最后一次 */
  const pendingBatchRef = useRef<Record<string, number>>({});
  /** 待执行的 rAF id；非 0 表示已有一帧在排队，滚动回调据此合并多次事件 */
  const frameRef = useRef(0);

  // 首帧必须同步量尺寸：等到 effect 再量会先按 containerWidth=0 摆一次单列布局，肉眼可见一跳。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    setViewportHeight(el.clientHeight);
  }, []);

  // 后续尺寸变化（窗口缩放、面板拖宽）交给 ResizeObserver。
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
    // ratioOf 变了就恰好在比例表变化时重排（D-009），滚动不触发它。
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
  // 每个已摆放卡片的中心点，坐标相对滚动内容顶部：SVG 层与滚动内容同一个坐标系，不是视口坐标系。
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

  /** 滚动位置按帧上报：wheel/trackpad 一次手势会打出几十个 scroll 事件，逐个 setState 会把
   *  整棵树重渲染几十次。 */
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      setScrollTop(el.scrollTop);
    });
  }, []);

  /** 场次导航里高亮的当前场次：最后一个「顶部还没滚过滚动位置」的 section；+1 是给亚像素滚动留容差。 */
  const activeSectionKey = useMemo(() => {
    let active: number | null = null;
    for (const section of layout.sections) {
      if (section.top <= scrollTop + 1) active = section.key;
    }
    return active ?? layout.sections[0]?.key ?? null;
  }, [layout.sections, scrollTop]);

  /** 场次跳转：滚到该 section 顶部；找不到 key 时什么都不做（筛选后目标场次可能已消失）。 */
  const jumpTo = useCallback(
    (sectionKey: number) => {
      const el = scrollRef.current;
      const section = layout.sections.find((candidate) => candidate.key === sectionKey);
      if (el && section) el.scrollTo({ top: section.top, behavior: "smooth" });
    },
    [layout.sections],
  );

  /** 卡片量到媒体原始尺寸后回调：比例变化足够大（`shouldAdoptRatio`）才采纳，
   *  同一帧内所有 src 合成一次状态更新与一次持久化，避免逐卡重排。 */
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
    // 一个节点都没有：只报空态，不给「清除筛选」按钮（用户还没建过东西）。
    return (
      <div className="flex h-full w-full items-center justify-center">
        <p className="px-6 text-center text-14 text-fg-subtle">{t.canvasEmpty}</p>
      </div>
    );
  }

  if (groups.length === 0) {
    // 有节点但被筛空：给出「清除筛选」，否则用户只能自己猜是哪个条件筛掉的。
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2">
        <p className="px-6 text-center text-14 text-fg-subtle">{t.canvasNoMatchingCards}</p>
        {hasActiveFilter && (
          <button type="button" className="btn-ghost btn-sm" onClick={onClearFilters}>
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
                  className={isHighlighted ? "stroke-accent" : "stroke-line-strong"}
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
                className="sticky top-0 z-10 bg-panel/95 px-2 py-1.5 text-12 font-medium text-fg-muted backdrop-blur-sm"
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
