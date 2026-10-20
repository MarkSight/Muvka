"use client";

/**
 * 生成候选条：横向排开的候选缩略图，或音频档的纵向播放器列表。
 *
 * UI owner：候选的排列、选中环；单张的画面呈现归 `MediaPreview`，分区与显隐判据归
 * `mediaCandidateStripModel.ts`（本组件只调 `partitionCandidates`/`shouldRenderCandidateStrip`）。
 * 数据通道：`candidates` 由调用方从候选查询或流式接口拿到，不缓存；单张「采用」交给 `onSelect`，
 * 本组件发起批量采用、人工批准与确认后删除图片；成功后失效带本项目 id 的查询让宿主重取。
 * 渲染状态：图片保留删除入口；唯一视频已采用且无回填入口时可隐藏；分镜图保留人工批准入口。
 * 失败候选不占格子，失败详情（条数、原因）不在条上呈现，由任务中心按任务显示
 * （2026-10-09 生成失败详情收敛到任务中心 D-002）；有可采用候选但都未采用时顶部显示「选择一张采用」引导；
 * 候选带 `gateStatus` 时每张下方显示门禁状态（通过 / 人工批准 / 未检查）。
 * 响应式：缩略图固定宽度（`SIZES`）并横向滚动，不随宿主变宽；音频档改成整宽纵向列表。无动画。
 * 不变量：被 `mediaCandidateStripModel.test.ts` 与 `MediaCandidateStripPreview.test.ts` 按源码文本扫描——
 * 必须保留 `partitionCandidates`/`shouldRenderCandidateStrip` 的导入、失败摘要行与失败重试入口不得回来
 * （2026-10-09 设计 D-002 禁止其 testid / prop 名 / 原因映射调用在源码出现）、
 * `onPreview` 的判空调用与 i18n 文案引用（`t.candidateAdopt`、`t.backfillCandidate`、`t.selected`）；
 * `visible` 的两处映射各有且只有一次。
 */
import { useConfirm } from "@/components/ConfirmDialog";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { api } from "@/lib/api";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  adoptCandidatesSequentially,
  approveCandidateGate,
  canManuallyApprove,
  candidateGateLabelKey,
  latestUnadoptedPerTarget,
  needsAdoption,
  partitionCandidates,
  shouldRenderCandidateStrip,
} from "./mediaCandidateStripModel";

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
  selected?: boolean;
  /** 视觉门禁状态，由宿主随候选提供；缺省则条上不显示状态、也不给人工批准入口。 */
  gateStatus?: string;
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
 * 失败候选不给格子也不给摘要行：一次烧掉十几次尝试不渲染空框，失败原因去任务中心看。
 * 图片保留单张删除入口，音频单张也展示（没有宿主主预览），视频沿用原显隐判据。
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
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  // 自发请求成功后让宿主的候选查询重取：宿主的 query key 都带项目 id，但各页写法不同，
  // 所以按「key 里含项目 id」失效，而不是猜某一页的 key。
  const refresh = () =>
    queryClient.invalidateQueries({ predicate: (query) => query.queryKey.includes(projectId) });
  const batchAdopt = useMutation({
    mutationFn: (ids: string[]) =>
      adoptCandidatesSequentially((path, init) => api(path, init), projectId, ids),
    onSuccess: (result) => {
      const first = result.failed[0];
      setMessage(first ? taskSubmissionErrorMessage(first.error, t) : null);
      refresh();
    },
    onError: (error) => setMessage(taskSubmissionErrorMessage(error, t)),
  });
  const approveKeyframe = useMutation({
    mutationFn: (candidateId: string) =>
      approveCandidateGate((path, init) => api(path, init), projectId, candidateId),
    onSuccess: () => {
      setMessage(null);
      refresh();
    },
    onError: (error) => setMessage(taskSubmissionErrorMessage(error, t)),
  });
  const deleteImage = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, {
        method: "DELETE",
        json: { confirmed: true },
      }),
    onSuccess: () => {
      setMessage(null);
      return refresh();
    },
    onError: () => setMessage(t.candidateDeleteFailed),
  });
  /** 确认框说明已采用图片的影响；取消不发请求，失败留在原候选列表重试。 */
  const removeImage = async (candidate: MediaCandidate) => {
    const accepted = await confirm({
      title: t.candidateDeleteImage,
      message: candidate.selected ? t.candidateDeleteSelectedConfirm : t.candidateDeleteConfirm,
      confirmLabel: t.candidateDeleteImage,
      destructive: true,
    });
    if (accepted) deleteImage.mutate(candidate.id);
  };
  const canDeleteImage = (candidate: MediaCandidate) =>
    kind === "image" && candidate.state === "succeeded" && !!candidate.filePath;
  // 分区只在候选变化时重算；失败候选在这里被剔除，不进格子也不参与显隐判据。
  const { visible } = useMemo(() => partitionCandidates(candidates), [candidates]);
  const unadopted = needsAdoption(visible);
  // 一个目标一张「最新可采用」；只有两个以上目标都待采用时才值得给批量入口。
  const batchIds = useMemo(() => latestUnadoptedPerTarget(candidates), [candidates]);
  // 唯一图片仍需要候选条提供删除入口；未采用的单张还需要采用入口。
  if (
    !shouldRenderCandidateStrip({
      visibleCount: visible.length,
      isAudio: kind === "audio",
      hasBackfillEntry: !!onBackfillEntry,
      hasUnadopted: unadopted,
      hasApprovable: kind === "image" && visible.some(canManuallyApprove),
      hasDeletable: visible.some(canDeleteImage),
    })
  )
    return null;
  const adoptGuide = unadopted && (
    // 引导：新候选不会自动成为当前版本，用人话说明采用意味着什么（D-063）。
    <div
      data-testid="candidate-adopt-guide"
      className="rounded-lg border border-status-awaiting-border bg-status-awaiting-soft px-2 py-1 text-11 text-status-awaiting-fg"
    >
      <p className="font-medium">{t.candidateAdoptGuide}</p>
      <p>{t.candidateAdoptHint}</p>
    </div>
  );
  const gateChip = (candidate: MediaCandidate) => {
    const key = candidateGateLabelKey(candidate.gateStatus);
    if (!key) return null;
    return (
      <span
        data-gate-status={candidate.gateStatus}
        className="chip mt-1 bg-chip text-11 text-fg-muted"
      >
        {t[key]}
      </span>
    );
  };
  const approveButton = (candidate: MediaCandidate) =>
    kind === "image" &&
    canManuallyApprove(candidate) && (
      <button
        type="button"
        className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-11"
        disabled={approveKeyframe.isPending}
        onClick={() => approveKeyframe.mutate(candidate.id)}
      >
        {t.candidateApproveKeyframe}
      </button>
    );

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-2">
        <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.candidates}</span>
        <span className="text-11 tabular-nums text-fg-subtle">{visible.length}</span>
        {batchIds.length > 1 && (
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-11"
            disabled={batchAdopt.isPending}
            onClick={() => batchAdopt.mutate(batchIds)}
          >
            {`${t.candidateAdoptAllLatest} (${batchIds.length})`}
          </button>
        )}
        {onBackfillEntry && (
          <button
            type="button"
            className={`btn-ghost px-2 py-0.5 text-11 ${batchIds.length > 1 ? "" : "ml-auto"}`}
            onClick={onBackfillEntry}
          >
            {t.backfillCandidate}
          </button>
        )}
      </div>
      {adoptGuide}
      {message && (
        <p role="alert" className="text-11 text-status-danger-fg">
          {message}
        </p>
      )}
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
                      title={t.candidateAdoptHint}
                      onClick={() => onSelect(candidate.id)}
                    >
                      {t.candidateAdopt}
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
                {gateChip(candidate)}
                {selectable && !candidate.selected && (
                  <button
                    type="button"
                    className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-11"
                    title={t.candidateAdoptHint}
                    onClick={() => onSelect(candidate.id)}
                  >
                    {t.candidateAdopt}
                  </button>
                )}
                {approveButton(candidate)}
                {canDeleteImage(candidate) && (
                  <button
                    type="button"
                    className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-11"
                    disabled={deleteImage.isPending}
                    onClick={() => void removeImage(candidate)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {t.candidateDeleteImage}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {dialog}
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
