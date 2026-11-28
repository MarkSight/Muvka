"use client";

/**
 * 「生成当前内容」按钮：按目标文档类型派发创作任务，并按任务表推进显示忙碌与失败。
 *
 * 数据通道：任务轮询 `["tasks", projectId]`（有 pending/running 任务时 1.5s 一次，空闲即停轮询）与
 * `POST /api/projects/{projectId}/creative-documents/generate`，成功后失效任务键。轮询 owner 是本
 * 组件自己——它需要知道自己派发的任务是否在跑。
 * 边界：任务执行归 `creative_document_generation` 的 worker；本组件不生成内容、不写文档。
 * 状态集合：空闲、提交中、目标已有活动任务（都禁用并转圈）、失败（红色文案）。任务还在跑时不显示失败
 * 原因，免得上一轮的错误盖住当前进度。
 * 响应式：竖排按钮加错误行，无专有断点。动画：仅按钮内旋转图标。
 */

import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import {
  type TaskLike,
  isCreativeDocumentTaskActive,
  latestCreativeDocumentFailure,
  taskButtonState,
} from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";

/** 可生成的创作文档类型；与 worker 的 `payload.target` 取值一一对应。 */
export type CreativeDocumentTarget =
  | "skeleton"
  | "strategy"
  | "episode_script"
  | "shooting_plan"
  | "storyboard_table"
  | "derived_assets";

/**
 * 按钮分级（D-032 一视图一 CTA）：默认 `secondary`，同屏多个消费点不会各自成为主 CTA；
 * 只有面板自身唯一主动作的消费点显式传 `primary`（每个可见视图最多一个）。
 */
export type CreativeDocumentButtonVariant = "primary" | "secondary";

/**
 * 派发一次创作文档生成，并把任务状态映射到按钮。
 *
 * 同一目标（有 `episodeId` 时按目标 + 集）已有活动任务时按钮禁用并显示「生成中」，所以连点不会重复
 * 派发；提交失败与任务失败都显示在同一条错误行上。`label` 可覆盖默认文案（例如「生成下一集」）。
 */
export function CreativeDocumentGenerateButton({
  projectId,
  target,
  episodeId,
  label,
  mode,
  variant = "secondary",
}: {
  projectId: string;
  target: CreativeDocumentTarget;
  episodeId?: string;
  label?: string;
  mode?: "repair";
  variant?: CreativeDocumentButtonVariant;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const refreshResult = useCallback(() => {
    if (!episodeId) return;
    if (target === "shooting_plan") {
      void queryClient.invalidateQueries({
        queryKey: ["episode-workspace", projectId, episodeId, target],
      });
    } else if (target === "derived_assets") {
      void queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId, episodeId] });
    } else if (target === "storyboard_table") {
      void queryClient.invalidateQueries({
        queryKey: ["episode-storyboard-table", projectId, episodeId],
      });
      void queryClient.invalidateQueries({ queryKey: ["episode-tracks", projectId, episodeId] });
    }
  }, [target, projectId, episodeId, queryClient]);
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some(
        (task) => task.state === "pending" || task.state === "running",
      )
        ? 1500
        : false,
  });
  const submit = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/creative-documents/generate`, {
        method: "POST",
        json: { target, ...(episodeId ? { episodeId } : {}), ...(mode ? { mode } : {}) },
      }),
    onSuccess: () => {
      invalidateTasksQuery(queryClient, projectId);
      refreshResult();
    },
  });
  const taskRows = tasks.data?.tasks ?? [];
  const active = isCreativeDocumentTaskActive(taskRows, target, episodeId);
  const previousActive = useRef(false);
  useEffect(() => {
    if (previousActive.current && !active) refreshResult();
    previousActive.current = active;
  }, [active, refreshResult]);
  const state = taskButtonState({
    label: label ?? (mode === "repair" ? t.autoRepairStoryboard : t.generateCurrentContent),
    activeLabel: mode === "repair" ? t.repairingStoryboard : t.generating,
    submittingLabel: t.generating,
    active,
    submitting: submit.isPending,
  });
  const taskFailure = latestCreativeDocumentFailure(taskRows, target, episodeId);
  const submitError = submit.error instanceof Error ? submit.error.message : null;
  const error = active ? null : (friendlySubmissionError(submitError, t) ?? taskFailure);

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className={variant === "primary" ? "btn" : "btn btn-secondary"}
        disabled={state.disabled}
        onClick={() => submit.mutate()}
      >
        {state.busy && <Loader2 size={13} className="animate-spin" />}
        {state.label}
      </button>
      {error && <p className="max-w-xl text-12 text-status-danger-fg">{error}</p>}
    </div>
  );
}

/**
 * 把提交失败的稳定 error code 翻成可读文案。
 *
 * 只认具名 code：`content_exists`、`project_brief_required` 各有专文，其余「缺上一步产物」的 code 统一
 * 提示先完成上一步；未识别的 code 原样显示原文，便于定位。
 */
function friendlySubmissionError(
  error: string | null,
  t: ReturnType<typeof useI18n>["t"],
): string | null {
  if (!error) return null;
  if (error === "content_exists") return t.contentAlreadyExists;
  // 从项目简介（brief）起步的场景没有「上一步」可完成，要去补项目简介，所以单独一条文案。
  if (error === "project_brief_required") return t.projectBriefRequired;
  if (
    [
      "chapter_events_required",
      "story_skeleton_required",
      "adaptation_strategy_required",
      "episode_script_required",
      "shooting_plan_required",
      "episode_assets_required",
    ].includes(error)
  ) {
    return t.completePreviousStep;
  }
  return error;
}
