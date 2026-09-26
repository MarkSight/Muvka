"use client";

/**
 * 生成候选条：横向排开的候选缩略图，或音频档的纵向播放器列表。
 *
 * UI owner：候选的排列、选中环与失败摘要行；单张的画面呈现归 `MediaPreview`，分区与显隐判据归
 * `mediaCandidateStripModel.ts`（本组件只调 `partitionCandidates`/`shouldRenderCandidateStrip`）。
 * 数据通道：`candidates` 由调用方从候选查询或流式接口拿到，本组件不发请求、不缓存。
 * 渲染状态：整条可能不渲染（单个成片且无失败、无回填入口时）；失败候选不占格子，折成一行摘要。
 * 响应式：缩略图固定宽度（`SIZES`）并横向滚动，不随宿主变宽；音频档改成整宽纵向列表。无动画。
 * 不变量：被 `mediaCandidateStripModel.test.ts` 与 `MediaCandidateStripPreview.test.ts` 按源码文本扫描——
 * 必须保留 `partitionCandidates`/`shouldRenderCandidateStrip` 的导入、失败摘要的 `data-testid`、
 * `onPreview` 的判空调用与三处 i18n 文案引用；`visible` 的两处映射各有且只有一次。
 */
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, Check } from "lucide-react";
import { useMemo } from "react";
import { partitionCandidates, shouldRenderCandidateStrip } from "./mediaCandidateStripModel";

/**
 * 候选的展示视图。
 *
 * 在 `CandidatePartitionInput` 之外带上提示词、模型与选中态：字段来自候选读模型，
 * 本组件只读不改。`generationSnapshotRef` 指向生成时的输入快照，本组件不消费。
 */
export interface MediaCandidate {
  prompt?: string | null;
  model?: string | null;
  remoteModel?: string | null;
  remoteProviderId?: string | null;
  generationSnapshotRef?: string | null;
  id: string;
  targetKind?: string;
  targetId?: string;
  mediaKind?: MediaKind;
  /** 媒体文件路径；null 表示还没有可播放的产物（未完成或失败）。 */
  filePath: string | null;
  state: string;
  errorReason?: string | null;
  selected?: boolean;
  /** 创建时间，epoch 毫秒；分区排序用它，缺省按 0 处理。 */
  createdAt?: number;
}

/** 缩略图固定宽度（px），让候选条在宽面板里也不会被撑大。 */
const SIZES: Record<"sm" | "md", number> = { sm: 72, md: 104 };

/**
 * 渲染候选条。
 *
 * 缩略图固定尺寸（不会在宽面板里被撑大），选中态画在缩略图自己身上（环 + 勾选角标）。
 * 音频没有有意义的缩略图，改成整宽的播放器列表。
 * 失败候选不给格子：一次烧掉十几次尝试原来会渲染十几个空框，现在折成一行。
 * `kind === "audio"` 时单选也会显示整条（音频没有宿主主预览），图像/视频则要两张以上才值得开条。
 */
export function MediaCandidateStrip({
  projectId,
  candidates,
  kind,
  ratio,
  onSelect,
  onPreview,
  className = "",
  size = "md",
  onBackfillEntry,
}: {
  projectId: string;
  candidates: MediaCandidate[];
  kind: MediaKind;
  ratio: string;
  onSelect: (candidateId: string) => void;
  onPreview?: (candidate: MediaCandidate) => void;
  className?: string;
  /** 缩略图尺寸。`sm` 用于密集的制作列表，其他位置用默认 `md`。 */
  size?: "sm" | "md";
  /** 回填入口；传入时即使没有可展示候选也会开条（回填本身值得占一行）。 */
  onBackfillEntry?: () => void;
}) {
  const { t } = useI18n();
  // 分区只在候选变化时重算；失败数、失败原因与可见列表是同一次遍历的结果。
  const { visible, failedCount, failureReason } = useMemo(
    () => partitionCandidates(candidates),
    [candidates],
  );
  // 单独的图像/视频候选已经由宿主主预览展示，对比条不再重复；音频例外，它没有主预览。
  if (
    !shouldRenderCandidateStrip({
      visibleCount: visible.length,
      failedCount,
      isAudio: kind === "audio",
      hasBackfillEntry: !!onBackfillEntry,
    })
  )
    return null;
  const failureNotice = failedCount > 0 && (
    // 失败摘要行：条数 + 原因 tooltip；只汇总不展开，失败的候选不进上面的格子。
    <div
      data-testid="candidate-failure-summary"
      className="flex items-center gap-1.5 rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-1 text-11 text-status-danger-fg"
      title={failureReason ?? undefined}
    >
      <AlertTriangle size={12} aria-hidden="true" />
      {`${failedCount} ${t.candidatesFailed}`}
    </div>
  );

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-2">
        <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.candidates}</span>
        <span className="text-11 tabular-nums text-fg-subtle">{visible.length}</span>
        {onBackfillEntry && (
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-11"
            onClick={onBackfillEntry}
          >
            {t.backfillCandidate}
          </button>
        )}
      </div>
      {failureNotice}
      {kind === "audio" ? (
        <div className="space-y-1.5">
          {visible.map((candidate) => {
            // 只有成功且有文件路径的候选能被选中；其余只显示状态，不给「使用」按钮。
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            return (
              <div key={candidate.id} className="flex items-center gap-2">
                <StateDot state={candidate.state} />
                <MediaPreview
                  projectId={projectId}
                  src={candidate.filePath}
                  kind="audio"
                  ratio={ratio}
                  state={candidate.state}
                  className="min-w-0 flex-1"
                />
                {candidate.selected ? (
                  <span className="chip shrink-0 bg-status-success-soft text-status-success-fg">
                    <Check size={11} aria-hidden="true" />
                    {t.selected}
                  </span>
                ) : (
                  selectable && (
                    <button
                      type="button"
                      className="btn-ghost shrink-0 px-2 py-0.5 text-13"
                      onClick={() => onSelect(candidate.id)}
                    >
                      {t.useCandidate}
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {visible.map((candidate) => {
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            return (
              <div key={candidate.id} className="shrink-0" style={{ width: SIZES[size] }}>
                {/* §7.3 F1：1:1 对比视口，内圈圆角，外面套选中环（§5.7）。 */}
                <div
                  className={`relative overflow-hidden rounded-lg border-2 ${
                    candidate.selected ? "border-accent" : "border-transparent"
                  }`}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={candidate.filePath}
                    kind={kind}
                    ratio={ratio}
                    viewport="square"
                    frame="compact"
                    state={candidate.state}
                    selected={candidate.selected}
                    className="w-full rounded-none border-0"
                    onClick={
                      candidate.filePath && onPreview ? () => onPreview(candidate) : undefined
                    }
                  />
                  <span className="absolute left-1 top-1">
                    <StateDot state={candidate.state} />
                  </span>
                </div>
                {selectable && !candidate.selected && (
                  <button
                    type="button"
                    className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-11"
                    onClick={() => onSelect(candidate.id)}
                  >
                    {t.useCandidate}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * §2.4/D-006 状态点配色：五态之外带上 `cancelled`、`stale` 两个中性态与恢复流程的临时态。
 *
 * 颜色从不单独承载语义——旁边的文案（或候选自己的状态文字）才是判据；这里固定 token 只是为了
 * 不留裸调色板类名。
 */
const STATE_DOT_CLASS: Record<string, string> = {
  idle: "bg-fg-subtle",
  queued: "bg-fg-subtle",
  generating: "bg-status-running",
  remote_pending: "bg-status-running",
  abandoned_pending: "bg-status-running",
  succeeded: "bg-status-success",
  failed: "bg-status-danger",
  cancelled: "bg-fg-subtle",
  expired: "bg-fg-subtle",
  stale: "bg-fg-subtle",
  ignored: "bg-fg-subtle",
};

/** 8px 状态点。未登记的状态按 `idle` 的中性色渲染，新状态不会让点消失。 */
function StateDot({ state }: { state: string }) {
  return (
    <span
      className={`block h-2 w-2 shrink-0 rounded-full ring-1 ring-media-scrim ${
        STATE_DOT_CLASS[state] ?? STATE_DOT_CLASS.idle
      }`}
    />
  );
}
