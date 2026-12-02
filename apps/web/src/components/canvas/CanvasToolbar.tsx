"use client";

/**
 * 画布顶栏提供视图切换、筛选、搜索与新建操作。下方视口工具提供密度、整理和适应视图。
 *
 * 数据通道：完全受控——筛选状态与全部动作都在调用方 `InfiniteCanvas.tsx`；本组件不持有筛选
 *   状态、不发请求、不调 mutation（D-030）。
 * 边界：只有 `tidyLabel` 一处按 `viewMode` 分支（决定显示哪个文案），按钮真正做什么由调用方的
 *   `onTidyLayout`/`onFitView` 决定。
 * 状态：没有 loading/error；选项集为空时下拉里就是空的。
 * 响应式：不分档，靠 flex-wrap 换行；筛选项浮层绝对定位，不撑高工具栏。
 * 动画：无。
 * 不变量：被 `CanvasVisualContract.test.tsx` 与 `InfiniteCanvasWaterfall.test.ts` 按源码文本扫描——
 *   源码不得出现带尺寸后缀的 shadow 或任意值 shadow；以 import 开头的行不得出现 query 层。
 *   前者还会渲染断言：纯图标按钮必须同时带 `aria-label` 与 `title`。
 */
import { useI18n } from "@/lib/i18n/provider";
import { LayoutGrid, Maximize, Search } from "lucide-react";
import { useState } from "react";
import { CanvasSearchResults } from "./CanvasSearchResults";
import type { CanvasNodeKind } from "./canvasGraph";
import type { CanvasSearchResult } from "./canvasNodeSearch";
import type { CanvasViewMode, WaterfallDensity } from "./canvasViewModel";

/** 工具栏里的一个场景筛选项；`key` 是场景键（`UNGROUPED_SCENE` 表示未归集的项）。 */
export interface CanvasSceneOption {
  key: number;
  label: string;
  count: number;
}

/** 工具栏里的一个节点种类筛选项。 */
export interface CanvasKindOption {
  kind: CanvasNodeKind;
  label: string;
}

/** 工具栏 props：全部受控，`null` 表示该筛选未启用。 */
export interface CanvasToolbarProps {
  viewMode: CanvasViewMode;
  onViewModeChange: (mode: CanvasViewMode) => void;
  sceneOptions: CanvasSceneOption[];
  /** null = 不按场景筛选 */
  selectedScenes: number[] | null;
  onScenesChange: (scenes: number[] | null) => void;
  kindOptions: CanvasKindOption[];
  /** null = 不按种类筛选 */
  selectedKinds: CanvasNodeKind[] | null;
  onKindsChange: (kinds: CanvasNodeKind[] | null) => void;
  keyword: string;
  onKeywordChange: (keyword: string) => void;
  /** 关系图视图下的节点搜索结果；瀑布视图下忽略 */
  searchResults?: CanvasSearchResult[];
  onSelectSearchResult?: (result: CanvasSearchResult) => void;
  density: WaterfallDensity;
  onDensityChange: (density: WaterfallDensity) => void;
  /** 图视图已有的自动排列模式，只用于选整理按钮的文案（图视图的「按场景/按种类」切换）；瀑布视图忽略 */
  graphLayoutMode: "type" | "scene";
  onTidyLayout: () => void;
  onFitView: () => void;
  /** 调用方已有的新建资产/新建分镜/批量操作按钮，原样渲染在末尾 */
  trailingActions?: React.ReactNode;
}

/** 切换列表里的一个值；清空后返回 null，因为 null 才是「不筛选」，空数组不表示任何状态。 */
function toggleInList<T>(list: T[] | null, value: T): T[] | null {
  const current = list ?? [];
  const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
  return next.length === 0 ? null : next;
}

/**
 * 通用的多选筛选下拉：只维护展开状态，选中值由父级控制。
 *
 * 有选中项时按钮显示数量，浮层里出现清除按钮；`selected` 为 null 表示全不选。
 */
function MultiSelectFilter<T extends string | number>({
  label,
  options,
  selected,
  onToggle,
  onClear,
}: {
  label: string;
  options: { value: T; label: string }[];
  selected: T[] | null;
  onToggle: (value: T) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const activeCount = selected?.length ?? 0;
  return (
    <div className="relative">
      <button
        type="button"
        className="btn-ghost btn-sm bg-panel"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        {label}
        {activeCount > 0 && <span className="text-accent-fg">({activeCount})</span>}
      </button>
      {open && (
        <div className="absolute left-0 top-full z-30 mt-1 w-48 space-y-1 rounded-xl border border-line bg-raised p-2 shadow-menu">
          {options.map((option) => (
            <label
              key={String(option.value)}
              className="flex items-center gap-2 rounded-lg px-1 py-1 text-12 text-fg hover:bg-hover-on-panel"
            >
              <input
                type="checkbox"
                checked={selected?.includes(option.value) ?? false}
                onChange={() => onToggle(option.value)}
              />
              {option.label}
            </label>
          ))}
          {activeCount > 0 && (
            <button
              type="button"
              className="btn-ghost btn-xs w-full justify-center"
              onClick={onClear}
            >
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染工具栏本体；视图切换是一组 `aria-pressed` 的胶囊按钮，密度是第二组。
 */
export function CanvasToolbar({
  viewMode,
  onViewModeChange,
  sceneOptions,
  selectedScenes,
  onScenesChange,
  kindOptions,
  selectedKinds,
  onKindsChange,
  keyword,
  onKeywordChange,
  searchResults,
  onSelectSearchResult,
  density,
  onDensityChange,
  graphLayoutMode,
  onTidyLayout,
  onFitView,
  trailingActions,
}: CanvasToolbarProps) {
  const { t } = useI18n();
  const [searchSelectedIndex, setSearchSelectedIndex] = useState(0);
  const [prevKeyword, setPrevKeyword] = useState(keyword);
  if (keyword !== prevKeyword) {
    setPrevKeyword(keyword);
    setSearchSelectedIndex(0);
  }
  // 本组件里唯一按 viewMode 分支的地方：只决定显示哪个已有 i18n 文案；
  // 按钮做什么完全由调用方的 onTidyLayout/onFitView 实现决定。
  const tidyLabel =
    viewMode === "waterfall"
      ? t.tidyLayout
      : graphLayoutMode === "type"
        ? t.arrangeByScene
        : t.arrangeByType;
  const fitLabel = t.fitView;

  return (
    <>
      <div data-testid="canvas-toolbar" className="canvas-tool-deck">
        {/* biome-ignore lint/a11y/useSemanticElements: a pill segmented track of view toggles; a <fieldset> would impose form semantics on non-form buttons. */}
        <div className="canvas-view-selector" role="group">
          <button
            type="button"
            data-testid="canvas-view-waterfall"
            aria-pressed={viewMode === "waterfall"}
            className={`rounded-full px-2 py-1 text-12 ${viewMode === "waterfall" ? "btn" : "btn-ghost"}`}
            onClick={() => onViewModeChange("waterfall")}
          >
            {t.canvasViewWaterfall}
          </button>
          <button
            type="button"
            data-testid="canvas-view-graph"
            aria-pressed={viewMode === "graph"}
            className={`rounded-full px-2 py-1 text-12 ${viewMode === "graph" ? "btn" : "btn-ghost"}`}
            onClick={() => onViewModeChange("graph")}
          >
            {t.canvasViewGraph}
          </button>
        </div>

        <div className="canvas-filter-pair">
          <MultiSelectFilter
            label={t.canvasFilterScene}
            options={sceneOptions.map((option) => ({
              value: option.key,
              label: `${option.label} (${option.count})`,
            }))}
            selected={selectedScenes}
            onToggle={(value) => onScenesChange(toggleInList(selectedScenes, value))}
            onClear={() => onScenesChange(null)}
          />

          <MultiSelectFilter
            label={t.canvasFilterKind}
            options={kindOptions.map((option) => ({ value: option.kind, label: option.label }))}
            selected={selectedKinds}
            onToggle={(value) => onKindsChange(toggleInList(selectedKinds, value))}
            onClear={() => onKindsChange(null)}
          />
        </div>
        <div className="canvas-search-box relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-subtle"
          />
          <input
            data-testid="canvas-search-input"
            className="input py-1 pl-6 text-12"
            placeholder={
              viewMode === "graph"
                ? (t.canvasSearchNodesPlaceholder ?? t.canvasSearchPlaceholder)
                : t.canvasSearchPlaceholder
            }
            value={keyword}
            onChange={(event) => onKeywordChange(event.target.value)}
            onKeyDown={(event) => {
              if (viewMode !== "graph") return;
              const count = searchResults?.length ?? 0;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (count > 0) {
                  setSearchSelectedIndex((prev) => (prev + 1) % count);
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (count > 0) {
                  setSearchSelectedIndex((prev) => (prev - 1 + count) % count);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (count > 0 && searchResults?.[searchSelectedIndex]) {
                  onSelectSearchResult?.(searchResults[searchSelectedIndex]);
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                onKeywordChange("");
              }
            }}
          />
          {viewMode === "graph" && keyword.trim().length > 0 && (
            <CanvasSearchResults
              results={searchResults ?? []}
              selectedIndex={searchSelectedIndex}
              onSelect={(item) => {
                onSelectSearchResult?.(item);
              }}
              onClose={() => onKeywordChange("")}
            />
          )}
        </div>

        {trailingActions && <div className="canvas-create-actions">{trailingActions}</div>}
      </div>
      <div className="canvas-layout-tools">
        <div className="canvas-density-selector" title={t.canvasDensityLabel}>
          {(["compact", "comfortable", "spacious"] as const).map((tier) => (
            <button
              key={tier}
              type="button"
              aria-pressed={density === tier}
              className={`rounded-full px-2 py-1 text-12 ${density === tier ? "btn" : "btn-ghost"}`}
              onClick={() => onDensityChange(tier)}
            >
              {tier === "compact"
                ? t.canvasDensityCompact
                : tier === "comfortable"
                  ? t.canvasDensityComfortable
                  : t.canvasDensitySpacious}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="btn-ghost btn-sm"
          title={tidyLabel}
          aria-label={tidyLabel}
          onClick={onTidyLayout}
        >
          <LayoutGrid size={14} />
          {tidyLabel}
        </button>
        {/* §5.2 图标按钮：本地化 aria-label + 可见 tooltip（下一步会发生什么） */}
        <button
          type="button"
          className="btn-ghost btn-sm"
          title={fitLabel}
          aria-label={fitLabel}
          onClick={onFitView}
        >
          <Maximize size={14} />
        </button>
      </div>
    </>
  );
}
