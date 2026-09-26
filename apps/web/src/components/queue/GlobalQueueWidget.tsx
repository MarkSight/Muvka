"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import {
  type QueueTask,
  QueueTaskCard,
  getTaskNavigationPath,
} from "@/components/queue/QueueTaskCard";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import { type TaskQueueFilter, useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ListTodo, Loader2, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import React, { useEffect, useMemo, useRef, useState } from "react";

export const QUEUE_PANEL_PAGE_SIZE = 30;

type GlobalQueueWidgetProps = {
  projectId: string;
  embedded?: boolean;
};

type BatchRetryResponse = {
  retried: QueueTask[];
  skipped: { id: string; reason: string }[];
};

type BatchDeleteResponse = {
  deleted: string[];
  skipped: { id: string; reason: string }[];
};

const FILTERS: readonly TaskQueueFilter[] = ["all", "succeeded", "failed"];

function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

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

  useEffect(() => {
    if (selectionInitializedFor.current === failedIdsKey) return;
    selectionInitializedFor.current = failedIdsKey;
    replaceAll(failedIds);
  }, [failedIds, failedIdsKey, replaceAll]);

  const visibleTasks = queue.byFilter(filter).slice(0, visibleCount) as QueueTask[];
  const hasMore = visibleCount < queue.byFilter(filter).length;
  const selectedTasks = failedTasks.filter((task) => selected.has(task.id));
  // A cost/duration quote is type-specific: only report one when the selection
  // is a single type, otherwise the confirm message would describe the batch
  // with the first task's type regardless of what is actually selected.
  const selectedTypes = new Set(selectedTasks.map((task) => task.type));
  const selectedTaskType: QueueTask["type"] | null =
    selectedTasks.length > 0 && selectedTypes.size === 1 ? (selectedTasks[0]?.type ?? null) : null;
  const allFailedSelected = failedTasks.length > 0 && selected.size === failedTasks.length;

  const cancelTask = useMutation({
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
    const path = getTaskNavigationPath(task);
    if (path) router.push(path);
  };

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
          className="panel flex items-center gap-2 rounded-full border border-line px-4 py-3 text-sm text-fg-heading shadow-menu"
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
              <h2 className="text-sm font-medium text-fg-heading">{t.queueTitle}</h2>
              {queue.activeCount > 0 && (
                <span className="text-xs tabular-nums text-status-running-fg">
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
            <p className="text-xs text-fg-subtle">{t.queueTabCloseHint}</p>
            <p className="text-xs text-fg-subtle">{t.queueServiceRestartHint}</p>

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
                <label className="flex items-center gap-2 text-xs text-fg-muted">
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
                      <BatchRetryButton
                        projectId={projectId}
                        taskType={selectedTaskType}
                        count={selectedTasks.length}
                        disabled={retryBatch.isPending || deleteBatch.isPending}
                        onConfirm={async (message) => {
                          if (!(await confirm(message))) return;
                          retryBatch.mutate(selectedTasks.map((task) => task.id));
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="btn btn-sm inline-flex items-center gap-1.5 text-status-danger-fg"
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
              <output className="rounded-lg border border-line bg-panel px-2 py-1.5 text-xs text-fg-muted">
                {feedback}
              </output>
            )}

            <div className="max-h-[min(28rem,60vh)] space-y-2 overflow-y-auto">
              {visibleTasks.map((task) => (
                <div key={task.id} className="space-y-1">
                  {filter === "failed" && (
                    <label className="flex items-center gap-2 px-1 text-xs text-fg-subtle">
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
                <p className="px-2 py-8 text-center text-xs text-fg-subtle">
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
  return (
    <button
      type="button"
      className="btn btn-sm inline-flex items-center gap-1.5"
      disabled={disabled}
      onClick={() => void onConfirm(message)}
    >
      {disabled && <Loader2 size={12} className="animate-spin" />}
      {t.queueRetrySelected}
    </button>
  );
}
