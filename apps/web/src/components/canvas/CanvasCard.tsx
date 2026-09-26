"use client";

/**
 * 瀑布流的节点卡：固定身份/状态条 + 由布局决定的固定高度媒体区 + 一个主操作 + hover/选中才出现的次要操作。
 *
 * 数据通道：数据与动作全部走 props，写入 owner 是 `InfiniteCanvas.tsx`（query 与 mutation 都在那边）；
 *   本文件不 import InfiniteCanvas.tsx（会成环），也不自己发请求或调 mutation（D-030）。
 * 边界：媒体画框的唯一 owner 是 `MediaPreview`（`frame="card"`），卡片外层不再套 aspect-ratio；
 *   卡片高度由瀑布布局引擎按 mediaHeight 给定，卡内内容不得改变它。
 * 状态：没有 loading/error 分支；`item.state` 原样转给 `MediaPreview`，卡本身不解释状态含义。
 * 响应式：宽度由 `width` prop 给定（密度档 compact/comfortable/spacious 见 `canvasViewModel.ts`），
 *   卡内不再分档。
 * 动画：只有次要操作层切 `opacity` + `transition-opacity`，不改布局高度（避免悬停时抖动）。
 * 不变量：被 `CanvasVisualContract.test.tsx` 与 `InfiniteCanvasWaterfall.test.ts` 按源码文本扫描——
 *   前者禁止非登记的 shadow 档（带尺寸后缀的 shadow 与任意值 shadow 都不得出现在源码里）、
 *   禁止 sky/emerald 原色类，并要求源码保留 `rounded-xl`、`border-accent`、`frame="card"`；
 *   后者只检查以 import 开头的行，这里不得引入 query 层（`@tanstack/react-query`、`@/lib/api`）。
 */
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { Film, Image as ImageIcon, Link2, Loader2, RefreshCw, Trash2, Wand2 } from "lucide-react";
import { type CanvasNodeKind, nodeKindColor } from "./canvasGraph";

/**
 * 一张卡要展示的全部数据，由瀑布投影（`projectWaterfallItems` + 调用方补充）产生。
 *
 * 字段是只读快照：卡不会回写任何一项，改数据要回到调用方的状态。
 */
export interface CanvasCardData {
  /** 画布节点 id，格式 `${prefix}:${refId}`，与瀑布 item、图的节点 id 同一套。 */
  id: string;
  kind: CanvasNodeKind;
  /** 身份条左侧的序号文本：分镜是「集-序」，视频轨是「#序」；其他种类缺省不显示。 */
  index?: string;
  title: string;
  subtitle?: string;
  /** 生成/任务状态字符串，取值由后端候选与任务决定；卡原样转给 `MediaPreview`，由它渲染失败/生成中/过期三态。 */
  state: string;
  /** 预览媒体；`src` 为 null 表示还没有产物，双击进灯箱与预览按钮都禁用。 */
  media: { kind: MediaKind; src: string | null };
  /** 画幅字符串（如 `"16:9"`），决定媒体区高度，不是像素值。 */
  previewRatio: string;
  /** 被多个场景引用时的次数；>= 2 才渲染「在 N 个场景复用」徽标。 */
  reuseCount?: number;
  /** 仅 promoMode 提供轨道画幅信息；其余场景为 null（或省略）。 */
  trackAspect?: { aspect: string; source: TrackAspectSource } | null;
}

/** 卡片高亮语义：选中态覆盖传入值（见 `effectiveHighlight`）；上游/下游来自关联高亮。 */
export type CanvasCardHighlight = "none" | "focus" | "upstream" | "downstream";

/** 主操作按钮的显示状态，由调用方按节点类型与任务状态算好。 */
export interface CanvasCardButtonState {
  /** 进行中：图标换成旋转指示，按钮仍可点击（点击行为由调用方决定）。 */
  busy: boolean;
  disabled: boolean;
  label: string;
}

/** 卡片 props：数据是只读快照，全部动作以回调交给调用方。 */
export interface CanvasCardProps {
  projectId: string;
  item: CanvasCardData;
  /** 卡片宽度（px），由瀑布布局按密度档给出。 */
  width: number;
  selected: boolean;
  highlight: CanvasCardHighlight;
  primary: CanvasCardButtonState;
  /** 交给调用方决定是单选还是加选，语义与图视图一致。 */
  onSelect: (modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  onOpenLightbox: () => void;
  onPrimaryAction: () => void;
  onPreview: () => void;
  onGeneratePrompt: () => void;
  onConnect: () => void;
  onDelete: () => void;
  /** 媒体自然尺寸回调（px），用于学习真实画幅；不传则不学习。 */
  onNaturalSize?: (width: number, height: number) => void;
}

// 故意复制（不 import）InfiniteCanvas.tsx 的 TrackAspectBadge/TRACK_ASPECT_SOURCE_BADGES：
// 这里 import InfiniteCanvas.tsx 会成环（InfiniteCanvas.tsx 要 import 本文件）。
// 标记与层级映射必须与那边一致——四层深度 tripwire 测试对两个调用点断言同一组值。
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

/**
 * 画幅徽标：显示画幅、来源层级名与深度数字。
 *
 * `source` 决定查找到第几层配置（request 1 → track 2 → project 3 → default 4）；
 * `data-aspect-source` 与 `data-aspect-lookup-depth` 是对外契约，四层深度的断言依赖它们。
 */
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

/**
 * 渲染一张节点卡。
 *
 * 选中态优先于传入的关联高亮（`effectiveHighlight`）；主操作图标按节点类型与有无产物切换，
 * 点击/键盘（Enter、空格）都走同一个 `onSelect`，并把修饰键透传给调用方。
 */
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
  // 视频轨用胶片图标；有产物用「重新生成」；没有产物用图片图标（首次生成）。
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
      {/* 身份/状态条：种类色点、可选序号、标题、轨道画幅徽标、复用徽标 */}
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
        {/* 阈值 2：只被一个场景引用不算复用，徽标会一直亮着反而变成噪声 */}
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

      {/* 固定高度媒体区：高度由布局引擎按画幅算出，内容不参与撑高；双击有产物时开灯箱 */}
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
        {/* 次要操作：只在 hover 或选中时出现，绝对定位盖在媒体区上，不改变媒体区高度 */}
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

      {/* 固定主操作：高度恒定为一行，busy 时只换图标不换文案 */}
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
