"use client";

/**
 * 任务队列页：列出项目的全部任务行，按状态过滤，支持单条停止/重试与失败任务的批量重试。
 *
 * 数据通道：`["tasks", projectId]` 一份查询（`refetchInterval` 2500ms 轮询）；长文本任务另外订阅
 * `useGenerationStream(taskLiveStreamKey(task, projectId))` 的实时片段，在任务行下方插一行预览。
 * 写操作走 `/tasks/{id}/retry|cancel` 与 `/tasks` 的 `cancel_unfinished` / `retry_batch` 动作，
 * 成功后由 `invalidateTasksQuery` 失效缓存，页面不改本地行。
 *
 * 状态集合：表格壳常驻（加载中在 tbody 里放 `LoadingPanel`）；项目一条任务都没有时显示 `EmptyState`
 * 引导，过滤无命中显示另一句提示，读或写失败只追加一条 `t.operationFailed` 提示条，不清已有行。
 *
 * 响应式：表格固定 `min-w-[800px]` 并放在 `overflow-x-auto` 里，窄屏靠横向滚动；页头按钮按需换行。
 *
 * 动画：只有处理中按钮上的 `animate-spin`。
 *
 * 不变量：
 *   1. 失败任务的勾选状态由页面持有（`useSelection`），批量栏只放全选与重试，勾选框必须贴在它真正
 *      选中的那一行上；
 *   2. 被 `tasksLayout.test.ts`、`progressiveLoading.test.ts`、`EmptyState.test.tsx` 与
 *      `resultVisualSystem.test.ts` 按源码文本扫描：不得出现结果视觉层的专属类名（测试用原始文本
 *      直接匹配），`LoadingPanel` 的引入与 `colSpan={7}` 也必须保留。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { TaskFailureDetails, TaskMetadata, formatTaskModel } from "@/components/TaskMetadata";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  formatTaskStreamItem,
  isTaskUnfinished,
  taskLiveStreamKey,
} from "@/lib/client/taskStreamPreview";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskType } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Square, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useMemo, useState } from "react";

/** 项目布局主区自带 `p-3 sm:p-6` 内边距；工具行要通栏，用负外边距抵掉。 */
const PAGE_TOOLBAR_BLEED = "-mx-3 -mt-3 sm:-mx-6 sm:-mt-6";

/** 任务行在本页用到的字段；`endTime` 为 null 表示任务还没结束。 */
interface TaskRow {
  id: string;
  type: string;
  description: string;
  model: string | null;
  state: string;
  /** 开始时间，单位 ms（epoch）；null 表示还没有 worker 接手。 */
  startTime: number | null;
  /** 失败原因原文；null 表示没有失败记录。 */
  failureReason: string | null;
  /** 已重试次数，表格里显示为 `retryCount + 1`（第几次执行）。 */
  retryCount: number;
  createdAt: number;
  payload?: Record<string, unknown>;
  relatedObject: { kind: string; id: string } | null;
  endTime: number | null;
}

function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/**
 * 任务队列页面：持有 `["tasks", projectId]` 查询与四个写操作（单条重试、单条停止、全部停止、单条删除），
 * 过滤档位记在本地 state。
 *
 * 写操作成功后只失效任务缓存，失败打一条控制台日志；都不改本地行。过滤档位是纯展示过滤，不触发新请求。
 */
export default function TasksPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("all");
  const { confirm, dialog } = useConfirm();

  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskRow[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: 2500,
  });

  const retry = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/retry`, { method: "POST" }),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: (err) => {
      console.error("Failed to retry task:", err);
    },
  });

  const cancelTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: (err) => {
      console.error("Failed to cancel task:", err);
    },
  });

  const cancelAll = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "cancel_unfinished" },
      }),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: (err) => {
      console.error("Failed to cancel all tasks:", err);
    },
  });

  const deleteTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/delete`, { method: "POST" }),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: (err) => {
      console.error("Failed to delete task:", err);
    },
  });

  const hasUnfinished = tasks.data?.tasks.some(isUnfinished) ?? false;
  const failedTasks = useMemo(
    () => tasks.data?.tasks.filter((task) => task.state === "failed") ?? [],
    [tasks.data?.tasks],
  );
  // 失败任务的勾选状态放在页面这一层（不在 `FailedBatchActions` 里）：勾选框要贴在被选中的表格行上，
  // 批量栏只放全选与重试。
  const failedSelection = useSelection(failedTasks.map((task) => task.id));

  return (
    <div className="space-y-4">
      <PageToolbar
        title={t.tasks}
        className={PAGE_TOOLBAR_BLEED}
        actions={
          hasUnfinished ? (
            <button
              type="button"
              className="btn-ghost btn-sm inline-flex items-center gap-1.5 whitespace-nowrap"
              disabled={cancelAll.isPending}
              onClick={() => cancelAll.mutate()}
            >
              {cancelAll.isPending ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Square size={12} />
              )}
              {t.stopAllTasks}
            </button>
          ) : undefined
        }
      />
      <div className="flex flex-wrap gap-2">
        {/* 档位名与任务状态同名，只有 active 特殊：它按「未结束」判断，不是一个真实的状态值。 */}
        {[
          ["all", t.queueTabAll],
          ["active", t.uiActiveTasks],
          ["failed", t.queueTabFailed],
          ["succeeded", t.queueTabCompleted],
          ["cancelled", t.state_cancelled],
        ].map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            className={filter === value ? "btn btn-secondary btn-sm" : "btn-ghost btn-sm"}
            onClick={() => setFilter(value ?? "all")}
          >
            {label}
          </button>
        ))}
      </div>
      {(tasks.isError || retry.isError || cancelTask.isError || cancelAll.isError) && (
        <p role="alert" className="text-14 text-status-danger-fg">
          {t.operationFailed}
        </p>
      )}
      <div className="panel overflow-x-auto">
        <FailedBatchActions projectId={projectId} tasks={failedTasks} selection={failedSelection} />
        <table className="w-full min-w-[800px] text-left text-12">
          <thead className="text-fg-subtle">
            <tr>
              <th className="w-8 px-3 py-2" />
              <th className="truncate overflow-hidden min-w-[110px] whitespace-nowrap px-3 py-2 font-medium">
                {t.taskType}
              </th>
              <th className="px-3 py-2 font-medium">{t.taskDescription}</th>
              <th className="truncate overflow-hidden w-40 whitespace-nowrap px-3 py-2 font-medium">
                {t.taskModel}
              </th>
              <th className="truncate overflow-hidden w-24 whitespace-nowrap px-3 py-2 font-medium">
                {t.taskState}
              </th>
              <th className="truncate overflow-hidden w-24 whitespace-nowrap px-3 py-2 font-medium">
                {t.uiDetails}
              </th>
              <th className="w-28 px-3 py-2 font-medium" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {tasks.isLoading && (
              <tr>
                <td colSpan={7} className="p-0">
                  <LoadingPanel label={t.loading} className="min-h-32 border-0" />
                </td>
              </tr>
            )}
            {tasks.data?.tasks
              .filter(
                (task) =>
                  filter === "all" ||
                  (filter === "active" ? isUnfinished(task) : task.state === filter),
              )
              .map((task) => (
                <Fragment key={task.id}>
                  <tr>
                    <td className="px-3 py-2">
                      {task.state === "failed" && (
                        <input
                          type="checkbox"
                          aria-label={`${t.queueRetry}: ${taskDescription(t, task) || task.type}`}
                          checked={failedSelection.selected.has(task.id)}
                          onChange={() => failedSelection.toggle(task.id)}
                        />
                      )}
                    </td>
                    <td className="truncate min-w-[110px] whitespace-nowrap px-3 py-2 text-fg-muted">
                      {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                    </td>
                    <td className="px-3 py-2 text-fg">
                      {taskDescription(t, task)}
                      {task.failureReason && <TaskFailureDetails reason={task.failureReason} />}
                    </td>
                    <td className="max-w-40 px-3 py-2 text-fg-muted">
                      <span className="block truncate" title={task.model ?? undefined}>
                        {formatTaskModel(task.model)}
                      </span>
                    </td>
                    <td className="truncate whitespace-nowrap px-3 py-2">
                      <StateChip state={task.state} />
                      {task.retryCount > 0 && (
                        <span className="ml-1 text-fg-subtle">×{task.retryCount + 1}</span>
                      )}
                    </td>
                    <td className="truncate whitespace-nowrap px-3 py-2 text-fg-subtle">
                      <TaskMetadata task={task} />
                    </td>
                    <td className="w-28 px-3 py-2 text-right">
                      {isUnfinished(task) && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap"
                          disabled={cancelTask.isPending}
                          onClick={() => cancelTask.mutate(task.id)}
                        >
                          {cancelTask.isPending && cancelTask.variables === task.id ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Square size={11} />
                          )}
                          {t.stop}
                        </button>
                      )}
                      {task.state === "failed" && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap"
                          disabled={retry.isPending}
                          onClick={() => retry.mutate(task.id)}
                        >
                          {retry.isPending && retry.variables === task.id && (
                            <Loader2 size={11} className="animate-spin" />
                          )}
                          {t.retry}
                        </button>
                      )}
                      {task.state === "failed" && (
                        <button
                          type="button"
                          className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap text-status-danger-fg"
                          aria-label={t.queueDelete}
                          title={t.queueDelete}
                          disabled={deleteTask.isPending}
                          onClick={() =>
                            void confirm({
                              message: t.queueDeleteConfirm,
                              confirmLabel: t.queueDelete,
                              destructive: true,
                            }).then((ok) => {
                              if (ok) deleteTask.mutate(task.id);
                            })
                          }
                        >
                          {deleteTask.isPending && deleteTask.variables === task.id ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Trash2 size={11} aria-hidden />
                          )}
                        </button>
                      )}
                    </td>
                  </tr>
                  <TaskLiveStream projectId={projectId} task={task} />
                </Fragment>
              ))}
            {!tasks.isLoading &&
              (tasks.data?.tasks.length ?? 0) > 0 &&
              !tasks.data?.tasks.some(
                (task) =>
                  filter === "all" ||
                  (filter === "active" ? isUnfinished(task) : task.state === filter),
              ) && (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-fg-subtle">
                    {t.uiNoMatchingTasks}
                  </td>
                </tr>
              )}
            {!tasks.isLoading && tasks.data?.tasks.length === 0 && (
              <tr>
                <td colSpan={7} className="p-3">
                  <EmptyState
                    spec={{
                      variant: "action",
                      iconKey: "plus",
                      titleKey: "workflowEmptyTasksTitle",
                      bodyKey: "workflowEmptyTasksBody",
                      primaryCta: {
                        labelKey: "workflowEmptyTasksCta",
                        href: `/p/${projectId}/production`,
                      },
                    }}
                  />
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {dialog}
    </div>
  );
}

/**
 * 失败任务的批量操作栏：全选/清空 + 批量重试，报价取自选中任务共享的类型。
 *
 * 一条失败任务都没有时整条栏不渲染（`return null`）。重试要先过确认弹窗，确认后才发 `retry_batch`；
 * 请求失败只在本栏里显示提示，不影响表格。`busy` 与 `failed` 都是本栏的局部状态。
 */
function FailedBatchActions({
  projectId,
  tasks,
  selection,
}: {
  projectId: string;
  tasks: TaskRow[];
  selection: ReturnType<typeof useSelection>;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 报价与耗时是按任务类型给的：从选中的任务推导（不是取第一条失败行），类型混杂时只报数量，
  // 确认弹窗才不会把整批说成另一种类型。
  const selectedTasks = tasks.filter((task) => selection.selected.has(task.id));
  const selectedTypes = new Set(selectedTasks.map((task) => task.type));
  const firstSelectedType = selectedTasks[0]?.type;
  const selectedTaskType: TaskType | null =
    selectedTasks.length > 0 && selectedTypes.size === 1 && firstSelectedType
      ? (firstSelectedType as TaskType)
      : null;
  const summary = useBatchActionSummary(projectId, selectedTaskType, selection.selected.size);
  const { confirm, dialog } = useConfirm();
  const selectedIds = selectedTasks.map((task) => task.id);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);

  if (tasks.length === 0) return null;

  const retrySelected = async () => {
    if (selectedIds.length === 0) return;
    const approved = await confirm({
      title: t.queueRetrySelected,
      message: summary.message,
      confirmLabel: t.queueRetrySelected,
    });
    if (!approved) return;
    setBusy(true);
    setFailed(false);
    try {
      await api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "retry_batch", taskIds: selectedIds },
      });
      await invalidateTasksQuery(queryClient, projectId);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const deleteSelected = async () => {
    if (selectedIds.length === 0) return;
    const approved = await confirm({
      title: t.queueDeleteSelected,
      message: interpolate(t.queueDeleteSelectedConfirm, { count: selectedIds.length }),
      confirmLabel: t.queueDeleteSelected,
      destructive: true,
    });
    if (!approved) return;
    setDeleting(true);
    setFailed(false);
    try {
      await api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "delete_batch", taskIds: selectedIds },
      });
      selection.clear();
      await invalidateTasksQuery(queryClient, projectId);
    } catch {
      setFailed(true);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2 text-12">
      <label className="inline-flex items-center gap-2 text-fg-muted">
        <input
          type="checkbox"
          aria-label={t.selectAllRows}
          checked={selectedIds.length === tasks.length}
          onChange={() =>
            selectedIds.length === tasks.length
              ? selection.clear()
              : selection.replaceAll(tasks.map((task) => task.id))
          }
        />
        {t.queueTabFailed} ({tasks.length})
      </label>
      <button
        type="button"
        className="btn-ghost btn-xs"
        disabled={busy || deleting || selectedIds.length === 0}
        onClick={() => void retrySelected()}
      >
        {t.queueRetrySelected}
      </button>
      <button
        type="button"
        className="btn-ghost btn-xs inline-flex items-center gap-1 text-status-danger-fg"
        disabled={busy || deleting || selectedIds.length === 0}
        onClick={() => void deleteSelected()}
      >
        {deleting ? (
          <Loader2 size={11} className="animate-spin" />
        ) : (
          <Trash2 size={11} aria-hidden />
        )}
        {t.queueDeleteSelected}
      </button>
      <span className="text-fg-subtle">{summary.loading ? t.loading : ""}</span>
      {failed && (
        <p role="alert" className="text-status-danger-fg">
          {t.operationFailed}
        </p>
      )}
      {dialog}
    </div>
  );
}

/** `isTaskUnfinished` 的本页别名，统一过滤与按钮显示两处的判断口径。 */
function isUnfinished(task: TaskRow) {
  return isTaskUnfinished(task);
}

/**
 * 队列里运行中的长文本任务下方的实时预览行。
 *
 * 没有流或流已结束时不渲染任何内容（返回 null，表格里不留空行）；结构化条目优先，没有条目才退回
 * 纯文本视图。这里只是实时反馈，任务结果以数据库为准。
 */
function TaskLiveStream({ projectId, task }: { projectId: string; task: TaskRow }) {
  const stream = useGenerationStream(taskLiveStreamKey(task, projectId));
  if (!stream || !isStreaming(stream)) return null;
  return (
    <tr>
      <td colSpan={7} className="px-3 pb-3">
        <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-surface p-2">
          {stream.items.length > 0 ? (
            <StreamingItemList
              items={stream.items}
              className="text-12"
              renderItem={(item) => <TaskStreamItem item={item} />}
            />
          ) : (
            <StreamingTextView text={stream.text} className="text-12" plain />
          )}
        </div>
      </td>
    </tr>
  );
}

/**
 * 流条目的一行渲染：结构化格式化结果优先，拿不到就原样字符串化。
 *
 * `formatTaskStreamItem` 返回 null 表示这个条目不是它能识别的形状，这时不能丢数据，直接显示原文。
 */
function TaskStreamItem({ item }: { item: unknown }) {
  const formatted = formatTaskStreamItem(item);
  if (!formatted) {
    return <span>{String(item ?? "")}</span>;
  }
  return (
    <span>
      <span className="text-fg">{formatted.primary}</span>
      {formatted.secondary && <span className="text-fg-subtle"> - {formatted.secondary}</span>}
    </span>
  );
}
