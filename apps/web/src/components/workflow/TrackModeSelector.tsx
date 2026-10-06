"use client";

/**
 * 每集轨道模式选择器：`full` 走完整流程，`fast` 走快捷流程。
 *
 * 数据来源：`useWorkflowAnchor` 的 `trackModeByEpisode` 与 `setTrackMode`（写 `PUT /workflow/session`）；
 * 本组件不发请求。
 * 状态集合：读会话时缺键按 `full` 处理；保存中（`isSaving`）两个选项都禁用，防止连点改出中间态。
 * 错误：写入失败时单选回退并显示 `workflowTrackSaveFailed`（`role=alert`），不再静默。
 * 边界：只改偏好，不碰已生成的分镜与轨；`fast` 下服务端会把被隐藏的待办标成 suppressed（见 `@markartland/shared`）。
 * 响应式：`flex-wrap` 加 `whitespace-nowrap`，窄屏折行但不截断标题。动画：无。
 */
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowTrackMode } from "@markartland/shared";
import { useConfirmWorkflowAction } from "./confirmationDescriptor";
import { useWorkflowAnchor } from "./useWorkflowAnchor";

/**
 * 渲染一个单集的两档单选。
 *
 * 切到 `fast` 且该集还有未生成分镜（`hasPendingStoryboardTodo`）时先弹确认，`pendingCount` 填进确认
 * 文案的 `{count}`；用户取消就保持原模式，同值重复点直接返回不发请求。
 */
export function TrackModeSelector({
  projectId,
  episodeId,
  hasPendingStoryboardTodo,
  pendingCount = 0,
}: {
  projectId: string;
  episodeId: string;
  hasPendingStoryboardTodo: boolean;
  pendingCount?: number;
}) {
  const { t } = useI18n();
  const { trackModeByEpisode, setTrackMode, isSaving, trackModeError } =
    useWorkflowAnchor(projectId);
  const { confirm, dialog } = useConfirmWorkflowAction();
  const current: WorkflowTrackMode = trackModeByEpisode[episodeId] ?? "full";

  const change = async (next: WorkflowTrackMode) => {
    if (next === current) return;
    if (next === "fast" && hasPendingStoryboardTodo) {
      const accepted = await confirm({
        titleKey: "workflowTrackFastConfirmTitle",
        messageKey: "workflowTrackFastConfirmMessage",
        messageParams: { count: pendingCount },
        confirmLabelKey: "workflowTrackFastConfirmAction",
        destructive: false,
      });
      if (!accepted) return;
    }
    setTrackMode(episodeId, next);
  };

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap"
      data-testid="track-mode-selector"
    >
      <span className="text-11 uppercase tracking-wider text-fg-subtle">
        {t.workflowGuideTrackModeTitle}
      </span>
      <div className="flex gap-1" role="radiogroup" aria-label={t.workflowGuideTrackModeTitle}>
        {(["full", "fast"] as const).map((mode) => (
          <label
            key={mode}
            className={`flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border px-2 py-1 text-12 ${current === mode ? "border-accent bg-accent-soft text-fg-heading" : "border-line text-fg-subtle hover:text-fg"}`}
          >
            <input
              type="radio"
              name={`workflow-track-mode-${episodeId}`}
              value={mode}
              checked={current === mode}
              disabled={isSaving}
              onChange={() => void change(mode)}
              className="accent-accent"
            />
            {mode === "full" ? t.workflowTrackFull : t.workflowTrackFast}
          </label>
        ))}
      </div>
      {trackModeError && (
        <span role="alert" className="text-12 text-status-danger-fg">
          {t.workflowTrackSaveFailed}
        </span>
      )}
      {dialog}
    </div>
  );
}
