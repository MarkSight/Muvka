"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { TaskFailureDetails, TaskMetadata, formatTaskModel } from "@/components/TaskMetadata";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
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

interface TaskRow {
  id: string;
  type: string;
  description: string;
  model: string | null;
  state: string;
  startTime: number | null;
  failureReason: string | null;
  retryCount: number;
  createdAt: number;
  payload?: Record<string, unknown>;
  relatedObject: { kind: string; id: string } | null;
  endTime: number | null;
}

function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

export default function TasksPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("all");
  const { confirm, dialog } = useConfirm();

  const tasks = useQuery({
    queryKey: ["tasks", projectId],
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
  // Failed-task selection lives here (not inside FailedBatchActions) so the
  // checkboxes can sit on the table rows they actually select — the batch bar
  // only shows the select-all + retry action.
  const failedSelection = useSelection(failedTasks.map((task) => task.id));

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-20 font-medium text-fg-heading">{t.tasks}</h1>
        {hasUnfinished && (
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
        )}
      </div>
      <div className="flex flex-wrap gap-2">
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
            className={filter === value ? "btn btn-sm" : "btn-ghost btn-sm"}
            onClick={() => setFilter(value ?? "all")}
          >
            {label}
          </button>
        ))}
      </div>
      {(tasks.isError || retry.isError || cancelTask.isError || cancelAll.isError) && (
        <p role="alert" className="text-sm text-status-danger-fg">
          {t.operationFailed}
        </p>
      )}
      <div className="panel overflow-x-auto">
        <FailedBatchActions projectId={projectId} tasks={failedTasks} selection={failedSelection} />
        <table className="w-full min-w-[800px] text-left text-xs">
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
  // A cost/duration quote is type-specific — derive it from the SELECTED tasks
  // (not from the first failed row), and report count only when the selection
  // mixes types, so the confirm message never misdescribes the batch.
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
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2 text-xs">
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

function isUnfinished(task: TaskRow) {
  return isTaskUnfinished(task);
}

/** A live preview row shown beneath a running long-text task in the queue. */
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
              className="text-xs"
              renderItem={(item) => <TaskStreamItem item={item} />}
            />
          ) : (
            <StreamingTextView text={stream.text} className="text-xs" plain />
          )}
        </div>
      </td>
    </tr>
  );
}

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
