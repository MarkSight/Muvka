"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import {
  formatTaskStreamItem,
  isTaskUnfinished,
  taskLiveStreamKey,
} from "@/lib/client/taskStreamPreview";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskType } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Square } from "lucide-react";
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
  relatedObject: { kind: string; id: string } | null;
  thumbnailPath?: string | null;
  endTime: number | null;
}

export default function TasksPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();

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
        <h1 className="text-lg font-semibold text-white">{t.tasks}</h1>
        {hasUnfinished && (
          <button
            type="button"
            className="btn-ghost inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 py-1 text-xs"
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
      <div className="panel overflow-x-auto">
        <FailedBatchActions projectId={projectId} tasks={failedTasks} selection={failedSelection} />
        <table className="w-full min-w-[800px] text-left text-xs">
          <thead className="text-zinc-500">
            <tr>
              <th className="w-8 px-3 py-2" />
              <th className="px-3 py-2 font-medium">{t.taskType}</th>
              <th className="px-3 py-2 font-medium">{t.taskDescription}</th>
              <th className="w-40 whitespace-nowrap px-3 py-2 font-medium">{t.taskModel}</th>
              <th className="w-24 whitespace-nowrap px-3 py-2 font-medium">{t.taskState}</th>
              <th className="w-24 whitespace-nowrap px-3 py-2 font-medium">{t.taskStart}</th>
              <th className="w-28 px-3 py-2 font-medium" />
            </tr>
          </thead>
          <tbody className="divide-y divide-edge">
            {tasks.isLoading && (
              <tr>
                <td colSpan={7} className="p-0">
                  <LoadingPanel label={t.loading} className="min-h-32 border-0" />
                </td>
              </tr>
            )}
            {tasks.data?.tasks.map((task) => (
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
                  <td className="px-3 py-2 font-mono text-zinc-400">
                    {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                  </td>
                  <td className="px-3 py-2 text-zinc-200">
                    {taskDescription(t, task)}
                    {task.failureReason && (
                      <span className="block text-red-400">{task.failureReason}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-zinc-400">{task.model ?? "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <StateChip state={task.state} />
                    {task.retryCount > 0 && (
                      <span className="ml-1 text-zinc-500">×{task.retryCount + 1}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-zinc-500">
                    {task.startTime ? new Date(task.startTime).toLocaleTimeString() : "—"}
                  </td>
                  <td className="w-28 px-3 py-2 text-right">
                    {isUnfinished(task) && (
                      <button
                        type="button"
                        className="btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-xs"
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
                        className="btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-xs"
                        disabled={retry.isPending}
                        onClick={() => retry.mutate(task.id)}
                      >
                        {retry.isPending && retry.variables === task.id && (
                          <Loader2 size={11} className="animate-spin" />
                        )}
                        {t.retry}
                      </button>
                    )}
                  </td>
                </tr>
                <TaskLiveStream projectId={projectId} task={task} />
              </Fragment>
            ))}
            {!tasks.isLoading && tasks.data?.tasks.length === 0 && (
              <tr>
                <td colSpan={6} className="p-3">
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
    try {
      await api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "retry_batch", taskIds: selectedIds },
      });
      await invalidateTasksQuery(queryClient, projectId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-edge px-3 py-2 text-xs">
      <label className="inline-flex items-center gap-2 text-zinc-300">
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
        className="btn-ghost px-2 py-1"
        disabled={busy || selectedIds.length === 0}
        onClick={() => void retrySelected()}
      >
        {t.queueRetrySelected}
      </button>
      <span className="text-zinc-500">{summary.loading ? t.loading : ""}</span>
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
      <td colSpan={6} className="px-3 pb-3">
        <div className="max-h-48 overflow-y-auto rounded border border-edge bg-surface p-2">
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
      <span className="text-zinc-200">{formatted.primary}</span>
      {formatted.secondary && <span className="text-zinc-500"> - {formatted.secondary}</span>}
    </span>
  );
}
