"use client";

import { useI18n } from "@/lib/i18n/provider";
import { LayoutGrid, Maximize, Search } from "lucide-react";
import { useState } from "react";
import type { CanvasNodeKind } from "./canvasGraph";
import type { CanvasViewMode, WaterfallDensity } from "./canvasViewModel";

/*
 * Toolbar: view switch, scene/type filters, keyword search, density, tidy,
 * fit-to-view, plus a slot for InfiniteCanvas's existing new-asset/
 * new-storyboard/batch-generate/batch-delete buttons. Fully controlled — all
 * state lives in InfiniteCanvas.tsx; this component holds no filter state and
 * calls no mutation itself (D-030).
 */

export interface CanvasSceneOption {
  key: number;
  label: string;
  count: number;
}

export interface CanvasKindOption {
  kind: CanvasNodeKind;
  label: string;
}

export interface CanvasToolbarProps {
  viewMode: CanvasViewMode;
  onViewModeChange: (mode: CanvasViewMode) => void;
  sceneOptions: CanvasSceneOption[];
  /** null = no scene filter applied */
  selectedScenes: number[] | null;
  onScenesChange: (scenes: number[] | null) => void;
  kindOptions: CanvasKindOption[];
  /** null = no kind filter applied */
  selectedKinds: CanvasNodeKind[] | null;
  onKindsChange: (kinds: CanvasNodeKind[] | null) => void;
  keyword: string;
  onKeywordChange: (keyword: string) => void;
  density: WaterfallDensity;
  onDensityChange: (density: WaterfallDensity) => void;
  /** graph view's existing auto-arrange mode; only used to pick the L8-c tidy
   *  label (the graph's "by scene"/"by type" toggle) — ignored in waterfall */
  graphLayoutMode: "type" | "scene";
  onTidyLayout: () => void;
  onFitView: () => void;
  /** InfiniteCanvas's existing new-asset / new-storyboard / batch action buttons, rendered unchanged */
  trailingActions?: React.ReactNode;
}

function toggleInList<T>(list: T[] | null, value: T): T[] | null {
  const current = list ?? [];
  const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
  return next.length === 0 ? null : next;
}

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
  density,
  onDensityChange,
  graphLayoutMode,
  onTidyLayout,
  onFitView,
  trailingActions,
}: CanvasToolbarProps) {
  const { t } = useI18n();
  // L8: the only viewMode-dependent branch this component contains — picking
  // which existing i18n label to show. What each button actually *does* is
  // entirely the caller's onTidyLayout/onFitView implementation (L8-a~d).
  const tidyLabel =
    viewMode === "waterfall"
      ? t.tidyLayout
      : graphLayoutMode === "type"
        ? t.arrangeByScene
        : t.arrangeByType;
  const fitLabel = t.fitView;

  return (
    <div
      data-testid="canvas-toolbar"
      className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-2 py-1.5"
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a pill segmented track of view toggles; a <fieldset> would impose form semantics on non-form buttons. */}
      <div className="flex items-center gap-1 rounded-full bg-chip p-0.5" role="group">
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

      <div className="relative">
        <Search
          size={12}
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-subtle"
        />
        <input
          data-testid="canvas-search-input"
          className="input py-1 pl-6 text-12"
          placeholder={t.canvasSearchPlaceholder}
          value={keyword}
          onChange={(event) => onKeywordChange(event.target.value)}
        />
      </div>

      <div
        className="flex items-center gap-1 rounded-full bg-chip p-0.5"
        title={t.canvasDensityLabel}
      >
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

      {trailingActions}
    </div>
  );
}
