"use client";

/**
 * 任务队列面板：右下角气泡展开成队列面板，也支持嵌进页面；可过滤、批量重试、单任务取消 / 重试 / 删除。
 *
 * 数据通道：`useTaskQueue`（每 30 秒轮询一次任务列表）提供任务与 `byFilter`；四个写动作各打 tasks 路由，
 * 成功后统一 `invalidateTasksQuery` 让列表重取。
 * 状态：面板自身没有 loading 态，列表空时按当前过滤器给空态文案；批量重试成功反馈「重试 N 条 / 跳过
 * M 条」，单任务失败与批量失败都写一行 `operationFailed`——`feedback` 是这些反馈的唯一出口。
 * 边界：只展示与发命令，不解释任务类型；状态呈现交给 `QueueTaskCard` 的 chip。
 * 分页：客户端分页，起始一页 30 条，「加载更多」每次追加一页；切换过滤器时重置回第一页。
 * 布局：`embedded` 为真时按内嵌渲染（不定位、不显示收起按钮），否则固定右下角；无断点分叉。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import {
  type QueueTask,
  QueueTaskCard,
  getTaskNavigationPath,
} from "@/components/queue/QueueTaskCard";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { batchRetryMessage } from "@/lib/client/retryPolicy";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import { type TaskQueueFilter, useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ListTodo, Loader2, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import React, { useEffect, useMemo, useRef, useState } from "react";

/** 客户端每页条数，也是「加载更多」每次追加的条数。 */
export const QUEUE_PANEL_PAGE_SIZE = 30;

/** `embedded` 为真时按内嵌布局渲染，不显示收起按钮也不用浮层定位。 */
type GlobalQueueWidgetProps = {
  projectId: string;
  embedded?: boolean;
};

/** 批量重试的返回：服务端把任务分成真的重试了的与被跳过的两类。 */
type BatchRetryResponse = {
  retried: QueueTask[];
  skipped: { id: string; reason: string }[];
};

type BatchDeleteResponse = {
  deleted: string[];
  skipped: { id: string; reason: string }[];
};

/** 面板暴露的三个过滤器；进行中的任务只在「全部」里看。 */
const FILTERS: readonly TaskQueueFilter[] = ["all", "succeeded", "failed"];

/** 把 `{key}` 占位符换成数字；缺值时保留原占位符，方便发现漏传。 */
function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/**
 * 渲染队列面板：气泡态只显示活动任务数，展开后是过滤器、批量区与任务列表。
 *
 * 失败集合变化时用 `replaceAll` 重置勾选（用 ref 记住已初始化的 key，避免每次渲染都覆盖用户选择）；
 * 只有选中单一任务类型时才有批量重试入口，混合类型在这里整块不渲染。
 */
export function GlobalQueueWidget({ projectId, embedded = false }: GlobalQueueWidgetProps) {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const queue = useTaskQueue(projectId);
  const { confirm, dialog } = useConfirm();
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<TaskQueueFilter>("all");
  const [visibleCount, setVisibleCount] = useState(QUEUE_PANEL_PAGE_SIZE);
  const [feedback, setFeedback] = useState<string | null>(null);
  const failedTasks = queue.byFilter("failed") as QueueTask[];
  const failedIds = useMemo(() => failedTasks.map((task) => task.id), [failedTasks]);
  const failedIdsKey = failedIds.join(",");
  const selectionInitializedFor = useRef<string | null>(null);
  const { selected, toggle, replaceAll, clear } = useSelection(failedIds);

  // 只有失败集合真的变了才重置勾选：集合不变时保留用户的逐个勾选
  useEffect(() => {
    if (selectionInitializedFor.current === failedIdsKey) return;
    selectionInitializedFor.current = failedIdsKey;
    replaceAll(failedIds);
  }, [failedIds, failedIdsKey, replaceAll]);

  // 客户端分页：只渲染已加载的部分，其余靠「加载更多」追加
  const visibleTasks = queue.byFilter(filter).slice(0, visibleCount) as QueueTask[];
  const hasMore = visibleCount < queue.byFilter(filter).length;
  const selectedTasks = failedTasks.filter((task) => selected.has(task.id));
  // 报价是按任务类型算的：只有选中单一类型才报，否则会拿第一条的类型描述整批
  const selectedTypes = new Set(selectedTasks.map((task) => task.type));
  const selectedTaskType: QueueTask["type"] | null =
    selectedTasks.length > 0 && selectedTypes.size === 1 ? (selectedTasks[0]?.type ?? null) : null;
  const allFailedSelected = failedTasks.length > 0 && selected.size === failedTasks.length;

  const cancelTask = useMutation({
    /** 取消单条任务；成功后失效任务列表，失败写一行反馈。 */
    mutationFn: (taskId: string) =>
      api(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
        {
          method: "POST",
        },
      ),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: () => setFeedback(t.operationFailed),
  });

  const retryTask = useMutation({
    /** 重试单条失败任务；只有 failed 会被重排，重排后变 pending，紧接着重复点就是空操作。 */
    mutationFn: (taskId: string) =>
      api(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/retry`,
        {
          method: "POST",
        },
      ),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: () => setFeedback(t.operationFailed),
  });

  const deleteTask = useMutation({
    /** 删除单条失败任务的记录；文件与业务行不动，未结束的任务服务端会拒绝。 */
    mutationFn: (taskId: string) =>
      api(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/delete`,
        {
          method: "POST",
        },
      ),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: () => setFeedback(t.operationFailed),
  });

  const retryBatch = useMutation({
    /**
     * 批量重试选中的失败任务；不是事务性的，服务端逐条重排。
     *
     * 返回里被跳过的条目逐条带原因（找不到，或提交时已经不是失败态），所以成功数与跳过数都要报给用户。
     */
    mutationFn: (taskIds: string[]) =>
      api<BatchRetryResponse>(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
        method: "POST",
        json: { action: "retry_batch", taskIds },
      }),
    onSuccess: (result) => {
      invalidateTasksQuery(queryClient, projectId);
      setFeedback(
        interpolate(t.queueRetryResult, {
          retried: result.retried.length,
          skipped: result.skipped.length,
        }),
      );
    },
    onError: () => setFeedback(t.operationFailed),
  });

  const deleteBatch = useMutation({
    mutationFn: (taskIds: string[]) =>
      api<BatchDeleteResponse>(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
        method: "POST",
        json: { action: "delete_batch", taskIds },
      }),
    onSuccess: (result) => {
      invalidateTasksQuery(queryClient, projectId);
      setFeedback(
        interpolate(t.queueDeleteResult, {
          deleted: result.deleted.length,
          skipped: result.skipped.length,
        }),
      );
    },
    onError: () => setFeedback(t.operationFailed),
  });

  const navigateToTask = (task: QueueTask) => {
    // 只有已知目标类型才有跳转路径；没有就留在当前页
    const path = getTaskNavigationPath(task);
    if (path) router.push(path);
  };

  // 过滤器的页签与空态文案各一套，键都是过滤器本身
  const labels: Record<TaskQueueFilter, string> = {
    all: t.queueTabAll,
    succeeded: t.queueTabCompleted,
    failed: t.queueTabFailed,
  };
  const emptyLabels: Record<TaskQueueFilter, string> = {
    all: t.queueEmptyAll,
    succeeded: t.queueEmptyCompleted,
    failed: t.queueEmptyFailed,
  };

  return (
    <div className={embedded ? "min-w-0" : "fixed bottom-4 right-4 z-40"}>
      {!expanded && !embedded ? (
        <button
          type="button"
          className="panel flex items-center gap-2 rounded-full border border-line px-4 py-3 text-13 text-fg-heading shadow-menu"
          aria-expanded={false}
          aria-label={t.queueTitle}
          onClick={() => setExpanded(true)}
        >
          <ListTodo size={18} aria-hidden />
          <span>{t.queueTitle}</span>
          {queue.activeCount > 0 && (
            <span className="rounded-full bg-status-running-soft px-2 py-0.5 text-12 font-semibold tabular-nums text-status-running-fg">
              {queue.activeCount}
            </span>
          )}
        </button>
      ) : (
        <section
          className={
            embedded
              ? "min-w-0"
              : "panel w-[min(34rem,calc(100vw-2rem))] overflow-hidden shadow-menu"
          }
          aria-label={t.queueTitle}
        >
          <div className="flex items-center justify-between gap-3 border-b border-line p-3">
            <div className="flex items-center gap-2">
              <ListTodo size={18} aria-hidden className="text-fg-muted" />
              <h2 className="text-14 font-medium text-fg-heading">{t.queueTitle}</h2>
              {queue.activeCount > 0 && (
                <span className="text-12 tabular-nums text-status-running-fg">
                  {queue.activeCount}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn-ghost btn-xs"
              hidden={embedded}
              aria-expanded
              aria-label={t.close}
              onClick={() => setExpanded(false)}
            >
              <ChevronDown size={15} aria-hidden />
            </button>
          </div>

          <div className="space-y-3 p-3">
            <p className="text-12 text-fg-subtle">{t.queueTabCloseHint}</p>
            <p className="text-12 text-fg-subtle">{t.queueServiceRestartHint}</p>

            <div className="flex gap-1" role="tablist" aria-label={t.queueTitle}>
              {FILTERS.map((nextFilter) => (
                <button
                  key={nextFilter}
                  type="button"
                  role="tab"
                  aria-selected={filter === nextFilter}
                  className={`rounded-full px-2.5 py-1 text-12 ${
                    filter === nextFilter
                      ? "bg-chip text-fg-heading"
                      : "text-fg-muted hover:text-fg"
                  }`}
                  onClick={() => {
                    setFilter(nextFilter);
                    setVisibleCount(QUEUE_PANEL_PAGE_SIZE);
                  }}
                >
                  {labels[nextFilter]} ({queue.byFilter(nextFilter).length})
                </button>
              ))}
            </div>

            {filter === "failed" && failedTasks.length > 0 && (
              <div className="space-y-2 rounded-xl border border-line bg-panel/60 p-2">
                <label className="flex items-center gap-2 text-12 text-fg-muted">
                  <input
                    type="checkbox"
                    checked={allFailedSelected}
                    onChange={() => (allFailedSelected ? clear() : replaceAll(failedIds))}
                  />
                  <span>{t.selectAllRows}</span>
                  <span className="text-fg-subtle">
                    ({selectedTasks.length}/{failedTasks.length})
                  </span>
                </label>
                {selectedTasks.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedTaskType && (
                      // 只在选中单一类型时出现：混合类型在这里没有批量重试入口
                      <BatchRetryButton
                        projectId={projectId}
                        taskType={selectedTaskType}
                        count={selectedTasks.length}
                        disabled={retryBatch.isPending || deleteBatch.isPending}
                        onConfirm={async (message) => {
                          const reasons = selectedTasks.map((task) => task.failureReason);
                          if (!(await confirm(batchRetryMessage(message, reasons, t)))) return;
                          retryBatch.mutate(selectedTasks.map((task) => task.id));
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="btn btn-outline btn-sm inline-flex items-center gap-1.5 text-status-danger-fg"
                      disabled={retryBatch.isPending || deleteBatch.isPending}
                      onClick={() => {
                        void confirm({
                          message: interpolate(t.queueDeleteSelectedConfirm, {
                            count: selectedTasks.length,
                          }),
                          confirmLabel: t.queueDeleteSelected,
                          destructive: true,
                        }).then((ok) => {
                          if (ok) deleteBatch.mutate(selectedTasks.map((task) => task.id));
                        });
                      }}
                    >
                      {deleteBatch.isPending ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Trash2 size={12} aria-hidden />
                      )}
                      {t.queueDeleteSelected}
                    </button>
                  </div>
                )}
              </div>
            )}

            {feedback && (
              <output className="rounded-lg border border-line bg-panel px-2 py-1.5 text-12 text-fg-muted">
                {feedback}
              </output>
            )}

            <div className="max-h-[min(28rem,60vh)] space-y-2 overflow-y-auto">
              {visibleTasks.map((task) => (
                <div key={task.id} className="space-y-1">
                  {/* pendingAction 只认当前任务自己的 mutation，其他卡片不受影响 */}
                  {filter === "failed" && (
                    <label className="flex items-center gap-2 px-1 text-12 text-fg-subtle">
                      <input
                        type="checkbox"
                        checked={selected.has(task.id)}
                        onChange={() => toggle(task.id)}
                        aria-label={`${t.queueSelectForRetry}: ${taskDescription(t, task) || task.type}`}
                      />
                      {t.queueSelectForRetry}
                    </label>
                  )}
                  <QueueTaskCard
                    task={task}
                    onCancel={(nextTask) => cancelTask.mutate(nextTask.id)}
                    onRetry={(nextTask) => retryTask.mutate(nextTask.id)}
                    onDelete={(nextTask) =>
                      void confirm({
                        message: t.queueDeleteConfirm,
                        confirmLabel: t.queueDelete,
                        destructive: true,
                      }).then((ok) => {
                        if (ok) deleteTask.mutate(nextTask.id);
                      })
                    }
                    onNavigate={navigateToTask}
                    pendingAction={
                      cancelTask.isPending && cancelTask.variables === task.id
                        ? "cancel"
                        : retryTask.isPending && retryTask.variables === task.id
                          ? "retry"
                          : deleteTask.isPending && deleteTask.variables === task.id
                            ? "delete"
                            : null
                    }
                  />
                </div>
              ))}
              {visibleTasks.length === 0 && (
                <p className="px-2 py-8 text-center text-12 text-fg-subtle">
                  {emptyLabels[filter]}
                </p>
              )}
            </div>

            {hasMore && (
              <button
                type="button"
                className="btn-ghost btn-sm w-full"
                onClick={() => setVisibleCount((count) => count + QUEUE_PANEL_PAGE_SIZE)}
              >
                {t.queueLoadMore}
              </button>
            )}
          </div>
        </section>
      )}
      {dialog}
    </div>
  );
}

/**
 * 批量重试按钮：按选中的任务类型与条数取报价 / 等待估计，把拼好的确认消息交给 `onConfirm`。
 *
 * 本组件只负责取数、拼消息与禁用态；弹确认、发请求都在调用方。
 */
function BatchRetryButton({
  projectId,
  taskType,
  count,
  disabled,
  onConfirm,
}: {
  projectId: string;
  taskType: QueueTask["type"] | null;
  count: number;
  disabled: boolean;
  onConfirm: (message: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const { message } = useBatchActionSummary(projectId, taskType, count);
  // 按钮自己不弹窗：把 costQuote / duration 拼好的消息交给调用方，由它确认后再提交
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm inline-flex items-center gap-1.5"
      disabled={disabled}
      onClick={() => void onConfirm(message)}
    >
      {disabled && <Loader2 size={12} className="animate-spin" />}
      {t.queueRetrySelected}
    </button>
  );
}
