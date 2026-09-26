"use client";

import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { Film, Image as ImageIcon, Link2, Loader2, RefreshCw, Trash2, Wand2 } from "lucide-react";
import { type CanvasNodeKind, nodeKindColor } from "./canvasGraph";

/*
 * Waterfall card: fixed identity/status strip, fixed-height media (driven by
 * the layout, never by content), one primary action, and secondary actions
 * that only render on hover/selection without shifting layout height. All
 * actions surface as typed callbacks — this component never imports
 * InfiniteCanvas.tsx (to avoid a cycle) and never calls a mutation itself
 * (D-030); the caller (InfiniteCanvas.tsx) owns every write.
 */

export interface CanvasCardData {
  id: string;
  kind: CanvasNodeKind;
  index?: string;
  title: string;
  subtitle?: string;
  state: string;
  media: { kind: MediaKind; src: string | null };
  previewRatio: string;
  /** >= 2 when the badge should render ("reused in N scenes") */
  reuseCount?: number;
  /** promoMode only; null elsewhere */
  trackAspect?: { aspect: string; source: TrackAspectSource } | null;
}

export type CanvasCardHighlight = "none" | "focus" | "upstream" | "downstream";

export interface CanvasCardButtonState {
  busy: boolean;
  disabled: boolean;
  label: string;
}

export interface CanvasCardProps {
  projectId: string;
  item: CanvasCardData;
  width: number;
  selected: boolean;
  highlight: CanvasCardHighlight;
  primary: CanvasCardButtonState;
  /** modifiers let the caller decide single-select vs. add-to-selection, matching graph-view semantics */
  onSelect: (modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  onOpenLightbox: () => void;
  onPrimaryAction: () => void;
  onPreview: () => void;
  onGeneratePrompt: () => void;
  onConnect: () => void;
  onDelete: () => void;
  onNaturalSize?: (width: number, height: number) => void;
}

// Duplicated (not imported) from InfiniteCanvas.tsx's TrackAspectBadge/
// TRACK_ASPECT_SOURCE_BADGES: importing InfiniteCanvas.tsx here would create
// a cycle (E05-F03 makes InfiniteCanvas.tsx import CanvasCard.tsx). Keep the
// markup and depth mapping identical so the existing four-layer-depth
// tripwire test passes unchanged for both call sites.
const TRACK_ASPECT_SOURCE_LABEL: Record<TrackAspectSource, keyof Dict> = {
  request: "canvasAspectSource_request",
  track: "canvasAspectSource_track",
  project: "canvasAspectSource_project",
  default: "canvasAspectSource_default",
};
const TRACK_ASPECT_LOOKUP_DEPTH: Record<TrackAspectSource, number> = {
  request: 1,
  track: 2,
  project: 3,
  default: 4,
};

function CardTrackAspectBadge({ aspect, source }: { aspect: string; source: TrackAspectSource }) {
  const { t } = useI18n();
  const depth = TRACK_ASPECT_LOOKUP_DEPTH[source];
  return (
    <span
      data-testid="track-aspect-badge"
      data-aspect-source={source}
      data-aspect-lookup-depth={depth}
      className="chip shrink-0 bg-surface px-1 py-0 text-10 text-fg-muted"
      title={interpolateMessage(t.canvasAspectBadgeTitle, { depth })}
    >
      {aspect} · {t[TRACK_ASPECT_SOURCE_LABEL[source]]} · {depth}
      {t.canvasAspectBadgeDepthUnit}
    </span>
  );
}

/*
 * §5.7 / §2.4：选中 = accent 描边 + accent-soft 底；关联高亮用登记语义色
 * （上游 = awaiting 青，下游 = success 绿），不再使用 sky/emerald 原色。
 * 描边类保持与迁移前同构，测试断言的 border-accent 语义不变。
 */
const HIGHLIGHT_BORDER: Record<CanvasCardHighlight, string> = {
  none: "border-line",
  focus: "border-accent bg-accent-soft ring-1 ring-accent",
  upstream: "border-status-awaiting-border ring-1 ring-status-awaiting-border",
  downstream: "border-status-success-border ring-1 ring-status-success-border",
};

export function CanvasCard({
  projectId,
  item,
  width,
  selected,
  highlight,
  primary,
  onSelect,
  onOpenLightbox,
  onPrimaryAction,
  onPreview,
  onGeneratePrompt,
  onConnect,
  onDelete,
  onNaturalSize,
}: CanvasCardProps) {
  const { t } = useI18n();
  const effectiveHighlight: CanvasCardHighlight = selected ? "focus" : highlight;
  const PrimaryIcon = item.kind === "track" ? Film : item.media.src ? RefreshCw : ImageIcon;

  return (
    <div
      data-testid="canvas-card"
      data-canvas-card={item.id}
      data-highlight={effectiveHighlight}
      className={`group relative select-none rounded-xl border result-surface result-structured ${HIGHLIGHT_BORDER[effectiveHighlight]}`}
      style={{ width }}
      onClick={(event) =>
        onSelect({ shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey })
      }
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onSelect({ shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey });
      }}
      // biome-ignore lint/a11y/useSemanticElements: cannot use <button> — the card hosts nested interactive controls (secondary actions, primary action button).
      role="button"
      tabIndex={0}
    >
      {/* fixed identity strip */}
      <div className="flex items-center gap-1 px-2 py-1">
        <span className={["h-2 w-2 shrink-0 rounded-full", nodeKindColor(item.kind)].join(" ")} />
        {item.index && (
          <span className="shrink-0 font-mono text-10 text-fg-subtle">{item.index}</span>
        )}
        <span className="flex-1 truncate text-12 font-medium text-fg-heading" title={item.title}>
          {item.title}
        </span>
        {item.trackAspect && (
          <CardTrackAspectBadge aspect={item.trackAspect.aspect} source={item.trackAspect.source} />
        )}
        {(item.reuseCount ?? 0) >= 2 && (
          <span
            data-testid="canvas-card-reuse-badge"
            className="chip shrink-0 bg-status-warning-soft px-1 py-0 text-10 text-status-warning-fg"
            title={t.canvasReusedInScenes.replace("{count}", String(item.reuseCount))}
          >
            {t.canvasReusedInScenes.replace("{count}", String(item.reuseCount))}
          </span>
        )}
      </div>

      {/* fixed-height media block; height is driven by the layout engine via the
          card's aspect ratio, never by content */}
      <div
        className="relative block w-full"
        onDoubleClick={(event) => {
          event.stopPropagation();
          if (item.media.src) onOpenLightbox();
        }}
      >
        {/* §7.3 F2 卡片档：唯一画框 owner 是 MediaPreview，外层不另套 aspect-ratio。
            卡内画框用 inner 8（§5.1「12 的容器里放 8 的媒体画框」）。 */}
        <MediaPreview
          projectId={projectId}
          src={item.media.src}
          kind={item.media.kind}
          ratio={item.previewRatio}
          state={item.state}
          alt={item.title}
          frame="card"
          className="w-full"
          onNaturalSize={onNaturalSize}
        />
        {/* secondary actions: hover/selected only, absolutely positioned so they
            never change the media block's height (no layout jump) */}
        <div
          data-testid="canvas-card-secondary-actions"
          className={`pointer-events-none absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 ${
            selected ? "pointer-events-auto opacity-100" : ""
          }`}
        >
          <button
            type="button"
            className="btn-ghost btn-xs bg-panel/90"
            title={t.previewLabel}
            aria-label={t.previewLabel}
            disabled={!item.media.src}
            onClick={(event) => {
              event.stopPropagation();
              onPreview();
            }}
          >
            <ImageIcon size={12} />
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs bg-panel/90"
            title={t.generatePrompt}
            aria-label={t.generatePrompt}
            onClick={(event) => {
              event.stopPropagation();
              onGeneratePrompt();
            }}
          >
            <Wand2 size={12} />
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs bg-panel/90"
            title={t.canvasConnectTo}
            aria-label={t.canvasConnectTo}
            onClick={(event) => {
              event.stopPropagation();
              onConnect();
            }}
          >
            <Link2 size={12} />
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs bg-panel/90 text-status-danger-fg"
            title={t.delete}
            aria-label={t.delete}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {/* fixed primary action */}
      <div className="px-2 py-1">
        <button
          type="button"
          className="btn-ghost btn-xs w-full justify-center"
          disabled={primary.disabled}
          onClick={(event) => {
            event.stopPropagation();
            onPrimaryAction();
          }}
        >
          {primary.busy ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <PrimaryIcon size={12} />
          )}
          {primary.label}
        </button>
      </div>
    </div>
  );
}
