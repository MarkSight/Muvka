"use client";

/**
 * 时间线里的单张候选卡（首页会话式生成与项目选择 D-006/D-025/D-013, T-E06-F07-037）：
 * 卡面只保留媒体帧本身（2026-10-03 反馈：卡面收干净，只显示提示词与图片），
 * 状态行、技术徽标与常规动作收进详情弹层；紧凑删除图标常显在媒体帧左上角。
 *
 * 数据通道：`CreationTimeline` 把父级聚合好的 `TimelineRequestView` / `TimelineOutputView` 与
 * 动作回调一起传进来；媒体统一走共享的 `MediaPreview` owner（授权入口
 * `GET /api/media-versions/[id]`，URL 只由 `mediaVersionUrl` 生成），本组件不发请求、不碰存储路径（D-011）。
 *
 * 详情入口：图片候选整幅可点（`MediaPreview` 的 overlay 按钮）；视频候选的画面点击仍是
 * 播放/暂停，音频候选是原生播放器，两者另给一枚「查看详情」角标。点开的是共享
 * `MediaLightbox`（画框几何、模态生命周期归它），本组件经 `meta`/`actions` 槽位注入
 * 请求状态、徽标与动作行。
 *
 * 状态集合：`ready`（有媒体版本就渲染媒体，没有则占位帧 + 待出图提示）、
 * `placeholder`/`materializing`（生成中，波动加载器）、`failed`/`quarantined`
 * （紧凑状态条，原始 reason 收在「技术细节」折叠里）。删除墓碑由聚合 owner 过滤；
 * 失败没有媒体可看，不提供详情弹层。
 *
 * 边界：动作可点与否由服务端给的 `actions` 与父级是否接线共同决定（F-017），
 * 本组件不自己判断模型能力；详情弹层里的删除二次确认是卡片自己的局部状态，卸载即丢。
 *
 * 响应式：网格轨道仍在 `creationHome.css`，图片/视频画框最大宽 176px
 * （2026-10-07 用户要求进一步缩小结果）；音频播放器行保持整宽。
 * 动画：生成中的波动加载器在 HTML 容器上位移，减少动效偏好下静止，状态文字保留。
 *
 * 历史：2026-09-22 起 ready 候选不再自建媒体元素，统一委托 `MediaPreview`（F-016/F-017 收口）；
 * 2026-10-03 起卡面收敛为「提示词 + 媒体」，原状态行/动作行移入详情弹层。
 */

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MediaLightbox } from "@/components/MediaLightbox";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { GLOBAL_VIDEO_PLAYBACK_GROUP } from "@/components/mediaPlaybackGroup";
import { previewAspect } from "@/components/mediaPreviewLayout";
import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  AlertCircle,
  Archive,
  CircleSlash,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  Music,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { GenerationWaveLoader } from "./GenerationWaveLoader";
import { explainGenerationFailure } from "./creationFailureModel";
import type {
  TimelineActionKind,
  TimelineOutputView,
  TimelineRequestView,
} from "./creationTimelineModel";
import { timelineCandidateStateKey, timelineStateKey } from "./creationTimelineModel";
import {
  formatAspectRatioLabel,
  formatDimensions,
  formatDurationMs,
  formatVersionDate,
  frameOrientationRatio,
  mediaRatioForOutput,
} from "./mediaVersionFormat";

/**
 * 单播放组：同一时刻只允许一个候选视频在播。这里用的是 `MediaPreview` 自己的全站默认组
 * （2026-09-24），只是换个名字导出以兼容既有引用；它不是时间线独享的组，
 * 因此候选视频和（比如）详情弹层里的视频也不会同时播。
 */
export const TIMELINE_PLAYBACK_GROUP = GLOBAL_VIDEO_PLAYBACK_GROUP;

/**
 * 查 i18n 词条；服务端返回了词表里没有的状态或原因 key 时原样返回 key（D-013）。
 * 宁可把 key 显示出来，也不要让画面上出现空状态。
 */
export function translateTimelineKey(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

/**
 * 候选卡能触发的下一步动作；父级给哪个回调，哪个按钮才可点。
 * 没接线的动作仍然渲染成禁用并解释原因（F-017），不要在这里过滤掉。
 */
export interface TimelineActionCallbacks {
  deletingOutputId?: string;
  onDownload?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onUseAsReference?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onVariant?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onExtend?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onRegenerate?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onArchive?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onDelete?: (output: TimelineOutputView, request: TimelineRequestView) => void;
}

/** 一张候选卡的输入：它所属的请求 + 这一个 output（同一请求下的兄弟 output 由父级分组）。 */
export interface CreationCandidateCardProps extends TimelineActionCallbacks {
  request: TimelineRequestView;
  output: TimelineOutputView;
}

/** 动作条的一项：`run` 指向 `TimelineActionCallbacks` 上的回调名，`labelKey` 是按钮文案的 i18n key。 */
interface ActionDef {
  kind: TimelineActionKind;
  labelKey: string;
}

// 2026-09-24：动作条只留三个属于这里的动作——下载、用作参考、存到项目；删除排在其后。
// 2026-10-03：整条动作行随详情弹层下钻，卡面上不再出现按钮。
// 变体/续写/重生成仍是真实的服务端动作，但不在本面渲染。
const ACTION_DEFS: readonly (ActionDef & { run: keyof TimelineActionCallbacks })[] = [
  { kind: "download", labelKey: "creationTimelineActionDownload", run: "onDownload" },
  {
    kind: "use_reference",
    labelKey: "creationTimelineActionUseReference",
    run: "onUseAsReference",
  },
  { kind: "archive", labelKey: "creationTimelineActionArchive", run: "onArchive" },
];

/**
 * 占位帧里的类型图标；认不出的 kind（含服务端新增的取值）退回图片图标，
 * 而不是渲染空白。图标都标了 `aria-hidden`，不进无障碍树。
 */
function KindIcon({ mediaKind }: { mediaKind: string }) {
  if (mediaKind === "video") return <Film size={18} aria-hidden="true" />;
  if (mediaKind === "audio") return <Music size={18} aria-hidden="true" />;
  return <ImageIcon size={18} aria-hidden="true" />;
}

/** 动作按钮的图标；`kind` 类型是封闭联合，正常不会走到 `undefined`。 */
function ActionIcon({ kind }: { kind: TimelineActionKind }) {
  switch (kind) {
    case "download":
      return <Download size={13} aria-hidden="true" />;
    case "use_reference":
      return <Copy size={13} aria-hidden="true" />;
    case "variant":
      return <Sparkles size={13} aria-hidden="true" />;
    case "extend":
      return <Scissors size={13} aria-hidden="true" />;
    case "regenerate":
      return <RefreshCw size={13} aria-hidden="true" />;
    case "archive":
      return <Archive size={13} aria-hidden="true" />;
    case "delete":
      return <Trash2 size={13} aria-hidden="true" />;
  }
}

/**
 * 详情弹层 meta 槽位：请求状态与出处（状态、模态、日期、局部失败、血缘）加上
 * 候选自身的状态徽标（就绪、画幅、分辨率、时长、原生音画、晚到）。
 * 卡面上不再出现这些信息，这里是它们唯一的展示处。
 */
function CandidateDetailMeta({
  request,
  output,
}: {
  request: TimelineRequestView;
  output: TimelineOutputView;
}) {
  const { t } = useI18n();
  const date = formatVersionDate(request.createdAt);
  // 2026-09-25：与 ready/native-audio 徽标同款外壳的技术元数据徽标，只显示数值、不带标签前缀，
  // 与资产 picker 既有的裸值约定一致（`formatMediaExtent` 等）。
  const aspectLabel = formatAspectRatioLabel(output.width, output.height, request.aspect);
  const resolutionLabel = formatDimensions(output.width, output.height);
  const durationLabel = formatDurationMs(output.durationMs);
  return (
    <div className="creation-candidate-detail-meta">
      <div className="creation-timeline-request-head">
        <span className="creation-timeline-state" data-request-state-label={request.state}>
          {translateTimelineKey(t, timelineStateKey(request.state))}
        </span>
        <span className="creation-timeline-meta">
          {request.modality}
          {date ? ` · ${date}` : ""}
        </span>
        {request.isPartial && (
          <span className="creation-timeline-badge" data-badge="partial">
            {t.creationTimelinePartialNotice}
          </span>
        )}
      </div>
      <p className="creation-candidate-state" data-candidate-state-label={output.state}>
        <span>{translateTimelineKey(t, timelineCandidateStateKey(output.state))}</span>
        {output.lateResult && (
          <span className="creation-timeline-badge" data-badge="late-result">
            {t.creationTimelineLateResult}
          </span>
        )}
        {output.hasNativeAudio && (
          <span className="creation-timeline-badge" data-badge="native-audio">
            {t.creationTimelineNativeAudio}
          </span>
        )}
        {aspectLabel && (
          <span className="creation-timeline-badge" data-badge="aspect-ratio">
            {aspectLabel}
          </span>
        )}
        {resolutionLabel && (
          <span className="creation-timeline-badge" data-badge="resolution">
            {resolutionLabel}
          </span>
        )}
        {durationLabel && (
          <span className="creation-timeline-badge" data-badge="duration">
            {durationLabel}
          </span>
        )}
      </p>
      {request.parentRequestId && (
        <p className="creation-timeline-lineage break-words" data-lineage="true">
          {interpolateMessage(t.creationTimelineLineage, { id: request.parentRequestId })}
          {request.operation ? ` · ${request.operation}` : ""}
        </p>
      )}
    </div>
  );
}

/**
 * 渲染一张候选卡。卡面纯展示（媒体帧 + 占位/失败说明）；详情弹层里的删除二次确认
 * 与所有会改服务端状态的动作都经 props 回调交给父级。
 *
 * 失败态的显示优先级：能归类就用分类文案，归类不了就用 `generic` 文案，原始原因串始终可以在
 * 「技术细节」里展开——分类只影响标题句和 `data-failure-category`，不吞掉原文。
 */
export function CreationCandidateCard(props: CreationCandidateCardProps) {
  const { t } = useI18n();
  const { output, request } = props;
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [surfaceDeleteOpen, setSurfaceDeleteOpen] = useState(false);
  const ready = output.state === "ready";
  const failed =
    output.state === "failed" || output.state === "quarantined" || output.state === "deleted";
  // 当前正在被处理（区别于终态）——决定占位帧里是否显示波动加载器。
  const inProgress = output.state === "placeholder" || output.state === "materializing";
  const progressState =
    output.state === "materializing" || request.state === "running" ? "running" : "queued";
  const mediaKind = output.mediaKind ?? request.modality;
  // 未知或缺失的 kind 退化成图片帧而不是什么都不渲染——与 picker 推测角色时的兜底一致。
  const previewKind: MediaKind =
    mediaKind === "video" || mediaKind === "audio" ? mediaKind : "image";
  const hasMedia =
    ready && typeof output.mediaVersionId === "string" && output.mediaVersionId !== "";
  // 授权媒体入口（owner 校验的 `GET /api/media-versions/[id]`）——和 Shell 的下载命令共用同一个 URL 出处，
  // 永远不是裸存储路径（D-011）。
  const mediaUrl =
    hasMedia && output.mediaVersionId ? mediaVersionUrl(output.mediaVersionId) : null;
  // 2026-09-24：结果网格把每个候选裁进两种固定框（4:3 横 / 3:4 竖），不按精确像素比留黑边。
  // 本地 ComfyUI 输出经常没有存下的尺寸元数据，于是用媒体加载后上报的实测尺寸补上。
  // 2026-09-25：在两者都还没有之前（整个生成中窗口），recipe 里冻结的请求画幅是唯一信号——
  // 少了它，占位帧不管用户要的是什么都默认竖版。
  const frameRatio = frameOrientationRatio(
    output.width ?? naturalSize?.width,
    output.height ?? naturalSize?.height,
    request.aspect,
  );
  const lightboxRatio =
    naturalSize && naturalSize.width > 0 && naturalSize.height > 0
      ? `${naturalSize.width}:${naturalSize.height}`
      : mediaRatioForOutput(output, request.aspect);

  const failure = explainGenerationFailure(output.errorReason);
  const cancelled = failure.category === "cancelled";

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );
  const deleteAction = actionsByKind.get("delete");
  const deleting = props.deletingOutputId === output.id;
  const canDelete =
    Boolean(props.onDelete) && deleteAction?.enabled === true && !props.deletingOutputId;

  /** 详情弹层的打开条件：有媒体可看（失败/占位候选没有可下钻的内容）。 */
  const detailAvailable = hasMedia && mediaUrl !== null;
  const surfaceDeleteButton = deleteAction ? (
    <button
      type="button"
      className="creation-candidate-delete"
      data-candidate-delete="open"
      disabled={!canDelete}
      aria-busy={deleting || undefined}
      aria-label={t.creationTimelineActionDelete}
      title={
        !props.onDelete
          ? t.creationTimelineActionUnavailable
          : deleteAction.disabledReasonKey
            ? translateTimelineKey(t, deleteAction.disabledReasonKey)
            : t.creationTimelineActionDelete
      }
      onClick={() => setSurfaceDeleteOpen(true)}
    >
      {deleting ? (
        <LoaderCircle size={13} className="creation-candidate-delete-progress" aria-hidden="true" />
      ) : (
        <ActionIcon kind="delete" />
      )}
    </button>
  ) : null;

  return (
    <li
      className="creation-candidate-card"
      data-candidate-state={output.state}
      data-candidate-id={output.id}
      data-candidate-terminal={failed ? (cancelled ? "cancelled" : "failed") : undefined}
    >
      {failed ? (
        <span className="creation-candidate-terminal">
          <span className="creation-candidate-status-icon" aria-hidden="true">
            {cancelled ? <CircleSlash size={16} /> : <AlertCircle size={16} />}
          </span>
          <span className="creation-candidate-status-copy">
            <span
              className="creation-candidate-error break-words"
              data-candidate-error="true"
              data-failure-category={failure.category}
              role={cancelled ? "status" : "alert"}
            >
              {translateTimelineKey(t, failure.messageKey)}
            </span>
            {output.errorReason && (
              <details className="creation-candidate-error-details">
                <summary>{t.creationFailureDetails}</summary>
                <code className="break-words">{output.errorReason}</code>
              </details>
            )}
          </span>
        </span>
      ) : (
        <span
          className="creation-candidate-frame"
          data-candidate-frame="true"
          data-candidate-kind={previewKind}
          data-candidate-has-media={hasMedia ? "true" : "false"}
          // 生成一开始就把占位帧钉到媒体将来占的同一个框（4:3/3:4，来自 `frameOrientationRatio`），
          // 这样波动加载器有真实画框可填，结果到达时卡片高度也不会跳。
          style={inProgress ? { aspectRatio: previewAspect(frameRatio) } : undefined}
        >
          {hasMedia && mediaUrl && previewKind === "audio" && (
            // 音频没有画面：原生播放器就是卡面本体，详情角标排在播放器右侧。
            <span className="creation-candidate-audio">
              <MediaPreview
                authorizedSrc
                className="creation-candidate-media min-w-0 flex-1"
                playbackGroup={TIMELINE_PLAYBACK_GROUP}
                src={mediaUrl}
                kind="audio"
                ratio={frameRatio}
                state="succeeded"
                alt={request.promptText || output.id}
              />
              <button
                type="button"
                className="creation-candidate-expand"
                data-candidate-detail="open"
                aria-label={t.creationTimelineCandidateDetail}
                title={t.creationTimelineCandidateDetail}
                onClick={() => setDetailOpen(true)}
              >
                <Maximize2 size={14} aria-hidden="true" />
              </button>
              {surfaceDeleteButton}
            </span>
          )}
          {hasMedia && mediaUrl && previewKind !== "audio" && (
            <MediaPreview
              authorizedSrc
              fit="cover"
              frame="compact"
              playbackGroup={TIMELINE_PLAYBACK_GROUP}
              src={mediaUrl}
              kind={previewKind}
              ratio={frameRatio}
              state="succeeded"
              alt={request.promptText || output.id}
              className="creation-candidate-media"
              // 图片候选整幅可点，直接下钻详情；视频候选保持画面点击=播放/暂停，
              // 详情入口让给右上角标。
              onClick={previewKind === "image" ? () => setDetailOpen(true) : undefined}
              onNaturalSize={(width, height) => setNaturalSize({ width, height })}
            />
          )}
          {hasMedia && mediaUrl && previewKind === "video" && (
            <button
              type="button"
              className="creation-candidate-expand"
              data-candidate-detail="open"
              aria-label={t.creationTimelineCandidateDetail}
              title={t.creationTimelineCandidateDetail}
              onClick={() => setDetailOpen(true)}
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )}
          {!hasMedia && (
            <>
              {/* 2026-09-24：候选真的在处理中时显示流动的波形填充——静态图标只说明
                「还没有媒体」，说明不了「现在正在做」。 */}
              {inProgress ? (
                <>
                  <GenerationWaveLoader />
                  <output
                    className="creation-candidate-progress"
                    data-progress-state={progressState}
                  >
                    <span className="creation-candidate-progress-icon" aria-hidden="true">
                      <LoaderCircle size={16} />
                    </span>
                    {progressState === "running"
                      ? t.creationTimelineStateRunning
                      : t.creationTimelineStateQueued}
                  </output>
                </>
              ) : (
                <KindIcon mediaKind={mediaKind} />
              )}
              {ready && (
                <span className="creation-timeline-note break-words" data-media-pending-note="true">
                  {t.creationTimelineMediaPendingNote}
                </span>
              )}
            </>
          )}
          {(previewKind !== "audio" || !hasMedia) && surfaceDeleteButton}
        </span>
      )}

      {failed && surfaceDeleteButton}
      {surfaceDeleteOpen && (
        <ConfirmDialog
          title={t.creationTimelineActionDelete}
          message={t.creationTimelineDeleteConfirm}
          confirmLabel={t.creationTimelineActionDelete}
          destructive
          onCancel={() => setSurfaceDeleteOpen(false)}
          onConfirm={() => {
            setSurfaceDeleteOpen(false);
            if (canDelete) props.onDelete?.(output, request);
          }}
        />
      )}

      {detailAvailable && detailOpen && mediaUrl && (
        <MediaLightbox
          authorizedSrc
          src={mediaUrl}
          kind={previewKind}
          ratio={lightboxRatio}
          title={request.promptText}
          prompt={request.promptText}
          onClose={() => {
            setDetailOpen(false);
            // 收起弹层时把删除二次确认一并复位，下次打开不残留上膛状态。
            setDeletePending(false);
          }}
          meta={<CandidateDetailMeta request={request} output={output} />}
          actions={
            <>
              {deletePending && (
                <div className="creation-candidate-delete-confirm">
                  <span className="min-w-0 flex-1 text-12">{t.creationTimelineDeleteConfirm}</span>
                  <button
                    type="button"
                    className="creation-candidate-action"
                    data-candidate-action="delete-confirm"
                    disabled={!canDelete}
                    onClick={() => {
                      if (canDelete) props.onDelete?.(output, request);
                      setDeletePending(false);
                    }}
                  >
                    {t.creationTimelineDeleteConfirmAction}
                  </button>
                  <button
                    type="button"
                    className="creation-candidate-action"
                    data-candidate-action="delete-cancel"
                    onClick={() => setDeletePending(false)}
                  >
                    {t.cancel}
                  </button>
                </div>
              )}
              <span className="creation-candidate-actions">
                {ACTION_DEFS.map((def) => {
                  const callback = props[def.run] as
                    | ((output: TimelineOutputView, request: TimelineRequestView) => void)
                    | undefined;
                  const action = actionsByKind.get(def.kind);
                  if (!action) return null;
                  // F-017：详情弹层里没有回应的动作保持可见、禁用并给出解释——绝不静默消失，
                  // 那样会把「未接线」伪装成「没有这个功能」。
                  const reason = !callback
                    ? t.creationTimelineActionUnavailable
                    : action.disabledReasonKey
                      ? translateTimelineKey(t, action.disabledReasonKey)
                      : null;
                  const enabled = Boolean(callback) && action.enabled;
                  return (
                    <button
                      key={def.kind}
                      type="button"
                      className="creation-candidate-action"
                      data-candidate-action={def.kind}
                      data-candidate-action-wired={callback ? "true" : "false"}
                      disabled={!enabled}
                      title={reason ?? undefined}
                      aria-disabled={enabled ? undefined : "true"}
                      onClick={() => {
                        if (!enabled || !callback) return;
                        callback(output, request);
                      }}
                    >
                      <ActionIcon kind={def.kind} />
                      {failed && def.kind === "regenerate"
                        ? t.creationTimelineRetry
                        : translateTimelineKey(t, def.labelKey)}
                    </button>
                  );
                })}
                {deleteAction && (
                  <button
                    type="button"
                    className="creation-candidate-action"
                    data-candidate-action="delete"
                    data-candidate-action-wired={props.onDelete ? "true" : "false"}
                    disabled={!canDelete}
                    aria-label={t.creationTimelineActionDelete}
                    title={
                      !props.onDelete
                        ? t.creationTimelineActionUnavailable
                        : deleteAction.disabledReasonKey
                          ? translateTimelineKey(t, deleteAction.disabledReasonKey)
                          : t.creationTimelineActionDelete
                    }
                    onClick={() => setDeletePending(true)}
                  >
                    <ActionIcon kind="delete" />
                    {t.creationTimelineActionDelete}
                  </button>
                )}
              </span>
            </>
          }
        />
      )}
    </li>
  );
}
