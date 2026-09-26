"use client";

/**
 * 时间线里的单张候选卡（首页会话式生成与项目选择 D-006/D-025/D-013, T-E06-F07-037）：
 * 渲染一个 output 的状态徽标、媒体帧与下一步动作。
 *
 * 数据通道：`CreationTimeline` 把父级聚合好的 `TimelineRequestView` / `TimelineOutputView` 与
 * 动作回调一起传进来；媒体统一走共享的 `MediaPreview` owner（授权入口
 * `GET /api/media-versions/[id]`，URL 只由 `mediaVersionUrl` 生成），本组件不发请求、不碰存储路径（D-011）。
 *
 * 状态集合：`ready`（有媒体版本就渲染媒体，没有则占位帧 + 待出图提示）、
 * `placeholder`/`materializing`（生成中，波动加载器）、`failed`/`quarantined`/`deleted`
 * （渲染归类后的失败说明，原始 reason 收在「技术细节」折叠里）。
 *
 * 边界：动作可点与否由服务端给的 `actions` 与父级是否接线共同决定（F-017），
 * 本组件不自己判断模型能力；放大与删除二次确认是卡片自己的局部状态，卸载即丢。
 *
 * 响应式：宽度由 `creationHome.css` 的结果网格决定（1 列 mobile、≥1024 两列、≥1440 三列）。
 * 动画：生成中的波动加载器在 CSS 里实现，`prefers-reduced-motion` 下退化为透明度变化。
 *
 * 历史：2026-09-22 起 ready 候选不再自建媒体元素，统一委托 `MediaPreview`（F-016/F-017 收口）。
 */

import { MediaLightbox } from "@/components/MediaLightbox";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { GLOBAL_VIDEO_PLAYBACK_GROUP } from "@/components/mediaPlaybackGroup";
import { previewAspect } from "@/components/mediaPreviewLayout";
import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import {
  Archive,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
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
import { timelineCandidateStateKey } from "./creationTimelineModel";
import {
  formatAspectRatioLabel,
  formatDimensions,
  formatDurationMs,
  frameOrientationRatio,
  mediaRatioForOutput,
} from "./mediaVersionFormat";

/**
 * 单播放组：同一时刻只允许一个候选视频在播。这里用的是 `MediaPreview` 自己的全站默认组
 * （2026-09-24），只是换个名字导出以兼容既有引用；它不是时间线独享的组，
 * 因此候选视频和（比如）放大后的 lightbox 视频也不会同时播。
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

// 2026-09-24：动作条只留三个属于这里的动作——下载、用作参考、存到项目。
// 删除有自己的角落按钮；变体/续写/重生成仍是真实的服务端动作，但不在本面渲染。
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
 * 渲染一张候选卡。纯展示 + 局部交互（放大 lightbox、删除二次确认），
 * 所有会改服务端状态的动作都经 props 回调交给父级。
 *
 * 失败态的显示优先级：能归类就用分类文案，归类不了就用 `generic` 文案，原始原因串始终可以在
 * 「技术细节」里展开——分类只影响标题句和 `data-failure-category`，不吞掉原文。
 */
export function CreationCandidateCard(props: CreationCandidateCardProps) {
  const { t } = useI18n();
  const { output, request } = props;
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const ready = output.state === "ready";
  const failed =
    output.state === "failed" || output.state === "quarantined" || output.state === "deleted";
  // 当前正在被处理（区别于终态）——决定占位帧里是否显示波动加载器。
  const inProgress = output.state === "placeholder" || output.state === "materializing";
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
  // 2026-09-25：与 ready/native-audio 徽标同款外壳的技术元数据徽标，只显示数值、不带标签前缀，
  // 与资产 picker 既有的裸值约定一致（`formatMediaExtent` 等）。
  const aspectLabel = formatAspectRatioLabel(output.width, output.height, request.aspect);
  const resolutionLabel = formatDimensions(output.width, output.height);
  const durationLabel = formatDurationMs(output.durationMs);

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );
  const deleteAction = actionsByKind.get("delete");
  const canDelete = Boolean(props.onDelete) && deleteAction?.enabled === true;

  return (
    <li
      className="creation-candidate-card"
      data-candidate-state={output.state}
      data-candidate-id={output.id}
    >
      <span className="creation-candidate-state">
        {translateTimelineKey(t, timelineCandidateStateKey(output.state))}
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
      </span>

      {/* F-016：共享的 `MediaPreview` owner 负责所有类型的渲染——授权入口、
          失败重试、先只取元数据且保持暂停的视频、以及每个时间线只播一个（`playbackGroup`）。
          没有存下媒体版本的候选保留可解释的占位帧。 */}
      <span
        className="creation-candidate-frame"
        data-candidate-frame="true"
        data-candidate-has-media={hasMedia ? "true" : "false"}
        // 生成一开始就把占位帧钉到媒体将来占的同一个框（4:3/3:4，来自 `frameOrientationRatio`），
        // 这样波动加载器有真实画框可填，结果到达时卡片高度也不会跳。
        style={inProgress ? { aspectRatio: previewAspect(frameRatio) } : undefined}
      >
        {hasMedia && mediaUrl && (
          <MediaPreview
            authorizedSrc
            fit="cover"
            playbackGroup={TIMELINE_PLAYBACK_GROUP}
            src={mediaUrl}
            kind={previewKind}
            ratio={frameRatio}
            state="succeeded"
            alt={output.id}
            className="creation-candidate-media"
            onNaturalSize={(width, height) => setNaturalSize({ width, height })}
          />
        )}
        {hasMedia && mediaUrl && previewKind !== "audio" && (
          <button
            type="button"
            className="creation-candidate-expand"
            aria-label={t.previewLabel}
            title={t.previewLabel}
            onClick={() => setExpanded(true)}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        )}
        {deleteAction && (
          <button
            type="button"
            className="creation-candidate-delete"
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
            <Trash2 size={14} aria-hidden="true" />
          </button>
        )}
        {!hasMedia && (
          <>
            {/* 2026-09-24：候选真的在处理中时显示流动的波形填充——静态图标只说明
                「还没有媒体」，说明不了「现在正在做」。 */}
            {inProgress ? <GenerationWaveLoader /> : <KindIcon mediaKind={mediaKind} />}
            {ready && (
              <span className="creation-timeline-note break-words" data-media-pending-note="true">
                {t.creationTimelineMediaPendingNote}
              </span>
            )}
            {failed && (
              <span
                className="creation-candidate-error break-words"
                data-candidate-error="true"
                data-failure-category={failure.category}
                role="alert"
              >
                {translateTimelineKey(t, failure.messageKey)}
                {output.errorReason && (
                  <details className="creation-candidate-error-details">
                    <summary>{t.creationFailureDetails}</summary>
                    <code className="break-words">{output.errorReason}</code>
                  </details>
                )}
              </span>
            )}
          </>
        )}
      </span>

      {deletePending && (
        <div className="creation-candidate-delete-confirm">
          <span className="min-w-0 flex-1 text-xs">{t.creationTimelineDeleteConfirm}</span>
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
          // F-017：本面没有回应的动作保持可见、禁用并给出解释——绝不静默消失，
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
      </span>
      {expanded && hasMedia && mediaUrl && previewKind !== "audio" && (
        <MediaLightbox
          authorizedSrc
          src={mediaUrl}
          kind={previewKind}
          ratio={lightboxRatio}
          title={request.promptText}
          prompt={request.promptText}
          onClose={() => setExpanded(false)}
        />
      )}
    </li>
  );
}
