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
 * 精修（D-716）：成功图片候选的操作行有「精修」入口，打开 `ImageRefineDialog`；衍生候选左下角显示血缘角标
 * （`candidateLineage`，来源仍在则点击滚动高亮来源格）；条首的进行中占位只读 `['tasks', projectId]` 共享缓存
 * （`skipToken`，不额外请求），任务终态后随候选列表失效刷新消失；失败详情仍归任务中心。
 * 响应式：缩略图固定宽度（`SIZES`）并横向滚动，不随宿主变宽；音频档改成整宽纵向列表。无动画。
 * 不变量：被 `mediaCandidateStripModel.test.ts` 与 `MediaCandidateStripPreview.test.ts` 按源码文本扫描——
 * 必须保留 `partitionCandidates`/`shouldRenderCandidateStrip` 的导入、失败摘要行与失败重试入口不得回来
 * （2026-10-09 设计 D-002 禁止其 testid / prop 名 / 原因映射调用在源码出现）、
 * `onPreview` 的判空调用与 i18n 文案引用（`t.candidateAdopt`、`t.backfillCandidate`、`t.selected`）；
 * `visible` 的两处映射各有且只有一次。
 */
import { useConfirm } from "@/components/ConfirmDialog";
import { type GridDestinationOption, ImageRefineDialog } from "@/components/ImageRefineDialog";
import { type MediaKind, MediaPreview, resolveMediaSrc } from "@/components/MediaPreview";
import { AudioEditDialog } from "@/components/audio/AudioEditDialog";
import { api } from "@/lib/api";
import type { TaskLike } from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import type { LightingSpec } from "@muvka/shared";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brush, Check, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type CandidateDerivationInput,
  adoptCandidatesSequentially,
  approveCandidateGate,
  canManuallyApprove,
  canRefineCandidate,
  candidateGateLabelKey,
  candidateLineage,
  latestUnadoptedPerTarget,
  needsAdoption,
  partitionCandidates,
  pendingPreviewState,
  shouldRenderCandidateStrip,
} from "./mediaCandidateStripModel";
import { selectPendingRefinements } from "./refinePendingModel";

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
  /** 采用时间，旧记录仅有创建时间。 */
  selectedAt?: number | null;
  /** 视觉门禁状态，由宿主随候选提供；缺省则条上不显示状态、也不给人工批准入口。 */
  gateStatus?: string;
  /** 创建时间，epoch 毫秒；分区排序用它，缺省按 0 处理。 */
  createdAt?: number;
  /** 衍生候选（精修 / 宫格 / 视角光影）的血缘读模型；原生生成 / 上传的候选不带。 */
  derivation?: CandidateDerivationInput;
  /** 分镜音频角色：预混为 mix，单句为 line。候选条只列 mix 行。 */
  audioRole?: "line" | "mix";
  /** 剪辑模式：逐句剪辑 lines、整段剪辑 whole、不可剪辑 null。 */
  audioEditMode?: "lines" | "whole" | null;
}

/** 精修对话框需要的宿主上下文；全部可选，缺省时对话框只提供不依赖上下文的能力。 */
export interface CandidateRefineContext {
  /** 宫格指派的目标选项（衍生行、同集分镜）。 */
  gridDestinations?: GridDestinationOption[];
  /** 「新建衍生」所属基础资产。 */
  newDerivedBaseAssetId?: string | null;
  /** 来源分镜所在场景的光影基准。 */
  lightingBaseline?: LightingSpec | null;
  /** 无可用模型空态里的「去设置」动作。 */
  onOpenSettings?: () => void;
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
  refine,
  storyboardId,
  onEditAudio,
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
  /** 精修对话框的宿主上下文；不传也显示精修入口。 */
  refine?: CandidateRefineContext;
  /** 所属分镜编号；音频剪辑对话框用它确认分镜目标。 */
  storyboardId?: string;
  /** 音频剪辑入口回调；不传时直接在本组件内打开 AudioEditDialog。 */
  onEditAudio?: (candidate: MediaCandidate) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  const [refineTarget, setRefineTarget] = useState<MediaCandidate | null>(null);
  const [audioEditTarget, setAudioEditTarget] = useState<MediaCandidate | null>(null);
  const [isNarrowScreen, setIsNarrowScreen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const cellRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => setIsNarrowScreen(window.innerWidth < 768);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  // 任务列表只读共享缓存（页面与外壳已订阅同一个 key），候选条不为占位再发请求。
  const tasks = useQuery<{ tasks: TaskLike[] }>({
    queryKey: tasksQueryKey(projectId),
    queryFn: skipToken,
  });
  const refineSubject = candidates.find((candidate) => candidate.targetKind && candidate.targetId);
  const pendingRefinements = refineSubject
    ? selectPendingRefinements(tasks.data?.tasks, {
        kind: refineSubject.targetKind ?? "",
        id: refineSubject.targetId ?? "",
      })
    : [];
  /** 滚动并高亮血缘来源格；来源已删除时角标不可点，不会走到这里。 */
  const focusParent = (parentId: string) => {
    cellRefs.current.get(parentId)?.scrollIntoView?.({ inline: "center", block: "nearest" });
    setHighlightId(parentId);
    setTimeout(() => setHighlightId((current) => (current === parentId ? null : current)), 1600);
  };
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
  const audioLineageBadge = (candidate: MediaCandidate) => {
    if (!candidate.derivation) return null;
    const derivationKind = candidate.derivation.kind;
    if (
      derivationKind !== "audio_trim" &&
      derivationKind !== "audio_splice" &&
      derivationKind !== "audio_speed"
    )
      return null;
    const base = candidate.derivation.sources?.find((source) => source.role === "base");
    const parentId = base?.sourceCandidateId ?? null;
    const parentExists = !!parentId && base?.sourceExists;
    const labelKey = `refineLineage_${derivationKind}` as keyof typeof t;
    const label = t[labelKey];
    const badgeClass = "chip shrink-0 bg-chip text-10 text-fg-muted";

    if (parentExists && parentId) {
      return (
        <button type="button" className={badgeClass} onClick={() => focusParent(parentId)}>
          {label}
        </button>
      );
    }
    return (
      <span className={badgeClass} title={t.refineParentDeleted}>
        {label}
      </span>
    );
  };
  const lineageBadge = (candidate: MediaCandidate) => {
    const lineage = candidateLineage(candidate.derivation);
    if (!lineage) return null;
    const badgeClass =
      "absolute bottom-1 left-1 max-w-full truncate rounded-lg bg-media-scrim px-1.5 py-0.5 text-10 text-overlay-fg";
    const label = t[lineage.labelKey];
    if (lineage.parentExists && lineage.parentCandidateId) {
      const parentId = lineage.parentCandidateId;
      return (
        <button type="button" className={badgeClass} onClick={() => focusParent(parentId)}>
          {label}
        </button>
      );
    }
    return (
      <span className={badgeClass} title={t.refineParentDeleted}>
        {label}
      </span>
    );
  };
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
            if (candidate.audioRole === "line") return null;
            // 只有成功且有文件路径的候选能被选中；其余只显示状态，不给「使用」按钮。
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            const lineage = audioLineageBadge(candidate);
            const canEdit =
              candidate.audioEditMode !== null &&
              candidate.audioEditMode !== undefined &&
              candidate.state === "succeeded";

            return (
              <div
                key={candidate.id}
                ref={(node) => {
                  if (node) cellRefs.current.set(candidate.id, node);
                  else cellRefs.current.delete(candidate.id);
                }}
                className={`flex items-center gap-2 ${highlightId === candidate.id ? "rounded-lg ring-2 ring-accent" : ""}`}
              >
                <StateDot state={candidate.state} />
                <MediaPreview
                  projectId={projectId}
                  src={candidate.filePath}
                  kind="audio"
                  ratio={ratio}
                  state={candidate.state}
                  className="min-w-0 flex-1"
                />
                {lineage}
                {canEdit && (
                  <button
                    type="button"
                    className="btn-ghost shrink-0 px-2 py-0.5 text-13"
                    disabled={isNarrowScreen}
                    title={isNarrowScreen ? t["audioEdit.narrowScreen"] : undefined}
                    onClick={() => {
                      if (onEditAudio) onEditAudio(candidate);
                      else setAudioEditTarget(candidate);
                    }}
                  >
                    {t["audioEdit.open"]}
                  </button>
                )}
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
          {pendingRefinements.map((pending) => (
            <div
              key={pending.taskId}
              data-testid="refine-pending-cell"
              className="shrink-0"
              style={{ width: SIZES[size] }}
            >
              <div className="relative overflow-hidden rounded-lg border-2 border-transparent">
                <MediaPreview
                  projectId={projectId}
                  src={null}
                  kind={kind}
                  ratio={ratio}
                  viewport="square"
                  frame="compact"
                  state={pendingPreviewState(pending.state)}
                  className="w-full rounded-none border-0"
                />
              </div>
              <p className="mt-1 text-center text-11 text-fg-muted">{t.refinePending}</p>
            </div>
          ))}
          {visible.map((candidate) => {
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            return (
              <div
                key={candidate.id}
                ref={(node) => {
                  if (node) cellRefs.current.set(candidate.id, node);
                  else cellRefs.current.delete(candidate.id);
                }}
                className={`shrink-0 ${highlightId === candidate.id ? "rounded-lg ring-2 ring-accent" : ""}`}
                style={{ width: SIZES[size] }}
              >
                {/* §7.3 F1：1:1 对比视口，内圈圆角，外面套选中环（§5.7）。 */}
                <div
                  data-candidate-current={Boolean(candidate.selected)}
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
                  {lineageBadge(candidate)}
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
                {(canRefineCandidate(candidate, kind) || canDeleteImage(candidate)) && (
                  <div className="media-candidate-actions mt-1 flex gap-1">
                    {canRefineCandidate(candidate, kind) && (
                      <button
                        type="button"
                        className="btn-ghost shrink-0 justify-center px-1.5 py-0.5"
                        title={t.refineAction}
                        aria-label={t.refineAction}
                        onClick={() => setRefineTarget(candidate)}
                      >
                        <Brush size={12} aria-hidden="true" />
                      </button>
                    )}
                    {canDeleteImage(candidate) && (
                      <button
                        type="button"
                        className="btn-ghost candidate-delete-action min-w-0 flex-1 justify-center px-1 py-0.5 text-11"
                        disabled={deleteImage.isPending}
                        onClick={() => void removeImage(candidate)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        {t.candidateDeleteImage}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {dialog}
      {refineTarget?.filePath && (
        <ImageRefineDialog
          projectId={projectId}
          candidateId={refineTarget.id}
          imageSrc={resolveMediaSrc(projectId, refineTarget.filePath) ?? ""}
          gridDestinations={refine?.gridDestinations}
          newDerivedBaseAssetId={refine?.newDerivedBaseAssetId}
          lightingBaseline={refine?.lightingBaseline}
          onOpenSettings={refine?.onOpenSettings}
          onClose={() => setRefineTarget(null)}
        />
      )}
      {audioEditTarget && (
        <AudioEditDialog
          projectId={projectId}
          storyboardId={storyboardId ?? audioEditTarget.targetId ?? ""}
          candidateId={audioEditTarget.id}
          onClose={() => setAudioEditTarget(null)}
        />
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
