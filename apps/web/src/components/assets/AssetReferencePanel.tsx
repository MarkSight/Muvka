/**
 * 资产引用反查面板：列出某个资产被哪些剧集/分镜/视频轨引用，并给跳转与「救援」重生成入口。
 *
 * UI owner：资产库与资产卡上的引用徽标（徽标与面板共用下面同一个 query，不会各打一次接口）。
 * 数据来源：`/api/projects/<项目 id>/asset-references`，查询键
 * `["asset-references", projectId, assetId, assetKind]`；本文件只是服务端 DTO 的客户端镜像，
 * 这样面板与徽标共用一个形状，又不必把 db 包拉进浏览器包。
 * 渲染状态：loading、error（可重试）、found=false（资产不存在）、有资产但零引用、正常分组列表，
 * 五个分支互斥。
 * 弹层：走共享 `useModalDialog`（原生 `<dialog>`，负责焦点陷阱、Esc 与焦点归还），不自己搭遮罩。
 * 注意：重生成按钮带 `promptMode: "regenerate"`，是显式重出提示词再派任务，不是复用旧提示词重跑。
 */
"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { useModalDialog } from "@/components/useModalDialog";
import { api, requestJson } from "@/lib/api";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import {
  type TaskSubmissionFailure,
  type TaskSubmissionResponse,
  failureMessage as failureMessageForLocale,
} from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Loader2, RefreshCw, X } from "lucide-react";
import { useRouter } from "next/navigation";
import React from "react";

// 服务端 `resolveAssetReferences` 输出的客户端镜像（`lib/server/assetReverseLookup.ts`）。
// 放在这里是为了让面板与资产卡徽标共用一个形状，又不必把 db 包拉进浏览器包。

/** join 行来自哪张关系表：剧集、分镜、视频轨三种挂接方式之一。 */
export type AssetReferenceSource = "episode" | "storyboard" | "video_track";
/**
 * 引用状态。
 * `active` 同项目正常引用；`cross_project` 指向别的项目；`dangling` 目标已不存在；
 * `unlinked_episode` 分镜或轨道本身没挂剧集。
 */
export type AssetReferenceStatus = "active" | "cross_project" | "dangling" | "unlinked_episode";

/** 一条引用记录；字段语义与服务端逐字对齐，改服务端 DTO 时这里要同步。 */
export interface AssetReferenceItem {
  /** join 行 id，列表的 key。 */
  joinId: string;
  source: AssetReferenceSource;
  status: AssetReferenceStatus;
  /** 被引用的资产 id。 */
  targetId: string;
  targetKind: "asset" | "derived_asset";
  /** 归属剧集；null 表示这条引用没有剧集上下文。 */
  scriptEpisodeId: string | null;
  /** 剧集号，仅供显示；null 表示剧集行缺失。 */
  episodeNumber: number | null;
  /** 分镜挂接时的分镜 id，其他来源为 null。 */
  storyboardId: string | null;
  /** 轨道挂接时的轨道 id，其他来源为 null。 */
  videoTrackId: string | null;
  /** 目标资产所属项目，跨项目提示靠它。 */
  targetProjectId: string | null;
  /** join 行上的顺序号，同组内展示为「镜 N」/「轨道 N」。 */
  order: number;
  /** 展示名；null 或缺省时按 source 拼兜底名。 */
  name?: string | null;
}

/** 按剧集分组的一组引用；`scriptEpisodeId` 为 null 表示这批引用没有剧集上下文。 */
export interface EpisodeReferenceGroup {
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  episodeName?: string | null;
  items: AssetReferenceItem[];
}

/** `found: false` 是资产不存在，与「存在但零引用」不是一回事，界面提示也不同。 */
export type AssetReferenceResult =
  | { found: true; byEpisode: EpisodeReferenceGroup[] }
  | { found: false };

/** 面板属性：被查资产的项目、id 与类型（决定打哪个接口与重生成时用哪组 id）。 */
export interface AssetReferencePanelProps {
  projectId: string;
  assetId: string;
  assetKind: "asset" | "derived_asset";
  onClose: () => void;
}

/**
 * 引用反查数据的唯一读取入口，资产卡徽标与面板共用。
 *
 * 查询键带上 `assetKind`：同一个 id 在两张表里可以是不同资产。失败时不重试、不降级成空列表，
 * 由调用方渲染错误态。
 */
export function useAssetReferenceResult(
  projectId: string,
  assetId: string,
  assetKind: "asset" | "derived_asset",
) {
  return useQuery({
    queryKey: ["asset-references", projectId, assetId, assetKind],
    queryFn: () =>
      api<AssetReferenceResult>(
        `/api/projects/${projectId}/asset-references?assetId=${encodeURIComponent(assetId)}&assetKind=${assetKind}`,
      ),
  });
}

/**
 * 引用反查弹层。
 *
 * `onClose` 是唯一的关闭出口：Esc / 遮罩（`onCancel`）与右上角按钮都归到它，宿主据此卸载面板。
 * 重生成动作不带成功回调，按钮状态只反映请求是否在途；生成结果由页面的任务列表体现。
 */
export function AssetReferencePanel({
  projectId,
  assetId,
  assetKind,
  onClose,
}: AssetReferencePanelProps) {
  const { t } = useI18n();
  const router = useRouter();
  // §5.6：弹层复用共享的 `useModalDialog`（原生 `<dialog>` → 焦点陷阱、Esc、焦点归还），
  // 不手搭 fixed 遮罩。`useModalDialog(true, onClose)` 里 true 是「始终打开」，
  // 关闭事件（Esc / 点遮罩）桥回 `onClose`。
  const dialogRef = useModalDialog(true, onClose);
  const query = useAssetReferenceResult(projectId, assetId, assetKind);
  const { confirm, dialog: confirmDialog } = useConfirm();
  /** 准入拒绝的文案；准入没过就没有任务，任务中心里查不到，只能在本面板说明。 */
  const [failureText, setFailureText] = React.useState<string | null>(null);
  const regenerate = useMutation({
    // 用 `requestJson` 读 409 体，而不是让 `api()` 把它压成一个不点名的 code——连贯性确认要靠失败项里的
    // `details.episodeId` 定位要写确认记忆的分集。返回准入失败项，其余状态码抛出交给 `isError`。
    mutationFn: async (confirmed: boolean): Promise<TaskSubmissionFailure[]> => {
      const result = await requestJson<
        TaskSubmissionResponse,
        { error?: string; failures?: TaskSubmissionFailure[] }
      >(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        // 「救援」是重生成/修复动作：派任务前一律重新出一份提示词，不复用旧提示词
        // （docs/designs/2026-09-05-提示词生成与媒体生成原子化.md）。
        json: {
          ...(assetKind === "derived_asset"
            ? { derivedAssetIds: [assetId] }
            : { assetIds: [assetId] }),
          promptMode: "regenerate",
          confirmed,
        },
      });
      if (result.ok) return [];
      const { failure } = result;
      if (failure.status === 0) throw new Error("network_unreachable");
      if (failure.status === 409 && failure.body?.failures?.length) return failure.body.failures;
      throw new Error(failure.body?.error ?? `request_failed_${failure.status}`);
    },
  });

  /**
   * 重生成入口：准入要求确认时弹框，确认后带 `confirmed: true` 重提一次并落确认记忆。
   *
   * 非准入类失败没有可确认的失败项，由 `regenerate.isError` 呈现，所以这里吞掉异常只处理准入结果。
   */
  const runRegenerate = async () => {
    setFailureText(null);
    const { failures } = await submitWithContinuityConfirmation(
      async (confirmed) => {
        try {
          return await regenerate.mutateAsync(confirmed);
        } catch {
          return [];
        }
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (episodeId) => void acknowledgeEpisodeContinuity(projectId, episodeId),
    );
    setFailureText(
      failures.length === 0
        ? null
        : failures.map((failure) => failureMessageForLocale(failure, t)).join("\n"),
    );
  };

  /**
   * 跳到生产页定位到这条引用：把来源类型折成 focus 参数，再挑出对应的目标 id。
   *
   * `scriptEpisodeId` 单独带上是为了让生产页切到该集；`focus` 只是定位提示，找不到目标时页面
   * 仍会打开。跳转前先关闭面板（宿主可能把面板挂在被跳走的页面上）。
   */
  function jumpToReference(item: AssetReferenceItem) {
    const focusKind =
      item.source === "storyboard"
        ? "storyboard"
        : item.source === "video_track"
          ? "videoTrack"
          : "episode";
    const focusId =
      item.source === "storyboard"
        ? item.storyboardId
        : item.source === "video_track"
          ? item.videoTrackId
          : item.scriptEpisodeId;
    const params = new URLSearchParams();
    if (item.scriptEpisodeId) params.set("scriptEpisodeId", item.scriptEpisodeId);
    if (focusId) params.set("focus", `${focusKind}:${focusId}`);
    router.push(`/p/${projectId}/production?${params.toString()}`);
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.assetReferences}
      className="relative z-10 m-auto flex max-h-[85dvh] w-full flex-col gap-3 overflow-hidden rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)]"
      // 窄屏用视口宽度减两侧各 16px 的留白；宽屏封顶 640px，避免长标题行过长。
      style={{ maxWidth: "min(640px, calc(100vw - 32px))" }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-18 font-medium text-fg-heading">{t.assetReferences}</h2>
        <button
          type="button"
          className="btn-ghost btn-xs shrink-0"
          onClick={onClose}
          aria-label={t.close}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto">
        {query.isLoading ? (
          <div className="flex items-center gap-2 py-6 text-14 text-fg-muted">
            <Loader2 size={14} className="animate-spin" />
            {t.loading}
          </div>
        ) : query.isError ? (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-status-danger-border bg-status-danger-soft p-3"
          >
            <p className="text-14 text-status-danger-fg">{t.assetRefFailed}</p>
            <button type="button" className="btn-ghost btn-xs" onClick={() => query.refetch()}>
              {t.retry}
            </button>
          </div>
        ) : query.data && !query.data.found ? (
          <p className="py-6 text-14 text-status-warning-fg">{t.assetRefNotFound}</p>
        ) : query.data && query.data.byEpisode.length === 0 ? (
          <p className="py-6 text-14 text-fg-subtle">{t.assetRefEmpty}</p>
        ) : (
          (query.data?.byEpisode ?? []).map((group) => (
            <div key={group.scriptEpisodeId ?? "__none__"} className="space-y-1.5">
              <div className="flex items-center gap-2 text-12 text-fg-muted">
                <span className="font-medium text-fg-heading">
                  {t.assetRefSourceEpisode}
                  {group.episodeNumber != null ? ` ${group.episodeNumber}` : ""}
                  {group.episodeName ? ` · ${group.episodeName}` : ""}
                </span>
              </div>
              {group.items.map((item) => (
                <ReferenceRow key={item.joinId} item={item} onJump={() => jumpToReference(item)} />
              ))}
            </div>
          ))
        )}
      </div>
      <div className="border-t border-line pt-3">
        <h3 className="mb-2 text-13 font-medium text-fg-muted">{t.rescueTitle}</h3>
        <div className="space-y-1.5">
          <button
            type="button"
            className="btn w-full"
            disabled={regenerate.isPending}
            onClick={() => void runRegenerate()}
          >
            {regenerate.isPending ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <RefreshCw size={12} />
            )}
            {regenerate.isPending ? t.generating : t.rescueRegenerateWithReference}
          </button>
          {regenerate.isError && (
            <p className="text-12 text-status-danger-fg">{t.assetRefFailed}</p>
          )}
          {failureText && (
            <p role="alert" className="whitespace-pre-wrap text-12 text-status-danger-fg">
              {failureText}
            </p>
          )}
          {[t.rescueInpaint, t.rescueFaceSwap, t.rescueUpscale].map((label) => (
            <div
              key={label}
              className="flex items-center justify-between rounded-lg border border-line bg-panel px-2 py-1.5 text-12 text-fg-subtle"
            >
              <span>{label}</span>
              <span className="text-fg-disabled">{t.rescueNotProvided}</span>
            </div>
          ))}
        </div>
      </div>

      {/* 连贯性确认弹框：`useConfirm` 的 dialog 必须在组件树里渲染一次才会出现。
          两个 dialog 都走 `showModal`，后开的确认框落在 top layer 上层，不会被本面板挡住。 */}
      {confirmDialog}
    </dialog>
  );
}

/**
 * 一条引用行：来源与状态徽标、展示名，以及按状态给出的动作（跳转 / 跨项目提示 / 无动作）。
 *
 * 跳转按钮只给 `active` 与 `unlinked_episode`：前者能定位到正常业务行，后者能定位到那个
 * 还没挂剧集的分镜/轨道；`dangling` 的目标已经没了，点了也无处可去。
 */
function ReferenceRow({
  item,
  onJump,
}: {
  item: AssetReferenceItem;
  onJump: () => void;
}) {
  const { t } = useI18n();
  const sourceLabel = sourceLabels(item.source, t);
  const statusLabel = statusLabels(item.status, t);
  // 展示名兜底：优先用服务端给的 `name`，没有就按来源拼——分镜与轨道用「镜 N」「轨道 N」，
  // 剧集只有集号可用，连集号都没有就退回来源名。
  const displayName =
    item.name ??
    (item.source === "episode"
      ? item.episodeNumber != null
        ? `${t.assetRefSourceEpisode} ${item.episodeNumber}`
        : t.assetRefSourceEpisode
      : item.source === "storyboard"
        ? item.order != null
          ? `镜 ${item.order}`
          : t.assetRefSourceStoryboard
        : item.order != null
          ? `轨道 ${item.order}`
          : t.assetRefSourceTrack);

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel p-2 text-12">
      <span className="chip bg-chip text-fg-muted">{sourceLabel}</span>
      <span className={`chip ${statusChips[item.status]}`}>{statusLabel}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg" title={displayName}>
        {displayName}
      </span>
      {item.status === "active" || item.status === "unlinked_episode" ? (
        <button type="button" className="btn-ghost btn-xs" onClick={onJump}>
          <ArrowUpRight size={12} />
          {item.status === "active" ? t.assetRefJumpToProduction : t.assetRefJumpToOrphan}
        </button>
      ) : item.status === "cross_project" && item.targetProjectId ? (
        <span className="text-11 text-status-warning-fg">
          {t.assetRefCrossProjectHint.replace("{project}", item.targetProjectId)}
        </span>
      ) : null}
    </div>
  );
}

/** 来源徽标文案：三种挂接方式各一句，键名与字典对齐。 */
function sourceLabels(source: AssetReferenceSource, t: ReturnType<typeof useI18n>["t"]): string {
  if (source === "episode") return t.assetRefSourceEpisode;
  if (source === "storyboard") return t.assetRefSourceStoryboard;
  return t.assetRefSourceTrack;
}

/** 状态徽标文案；四态各有独立词条，改状态枚举时这里会因索引缺失而立刻暴露。 */
function statusLabels(status: AssetReferenceStatus, t: ReturnType<typeof useI18n>["t"]): string {
  if (status === "active") return t.assetRefStatusActive;
  if (status === "cross_project") return t.assetRefStatusCrossProject;
  if (status === "dangling") return t.assetRefStatusDangling;
  return t.assetRefStatusUnlinked;
}

/**
 * §2.4 五态语义色（主题不可覆盖）：chip 本体保持中性，只有语义用 -soft 底 + -fg 字。
 * `active`（引用有效）→ success；`cross_project`（跨项目提示）→ warning；
 * `dangling`（断链）→ danger；`unlinked_episode`（游离集）→ awaiting（待确认）。
 */
const statusChips: Record<AssetReferenceStatus, string> = {
  active: "bg-status-success-soft text-status-success-fg",
  cross_project: "bg-status-warning-soft text-status-warning-fg",
  dangling: "bg-status-danger-soft text-status-danger-fg",
  unlinked_episode: "bg-status-awaiting-soft text-status-awaiting-fg",
};
