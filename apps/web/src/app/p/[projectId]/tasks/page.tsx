"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { formatTaskStreamItem } from "@/lib/client/taskStreamPreview";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Square } from "lucide-react";
import { useParams } from "next/navigation";
import { Fragment } from "react";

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
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["tasks", projectId] }),
  });

  const cancelTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["tasks", projectId] }),
  });

  const cancelAll = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "cancel_unfinished" },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["tasks", projectId] }),
  });

  const hasUnfinished = tasks.data?.tasks.some(isUnfinished) ?? false;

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
        <table className="w-full min-w-[760px] text-left text-xs">
          <thead className="text-zinc-500">
            <tr>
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
                <td colSpan={6} className="p-0">
                  <LoadingPanel label={t.loading} className="min-h-32 border-0" />
                </td>
              </tr>
            )}
            {tasks.data?.tasks.map((task) => (
              <Fragment key={task.id}>
                <tr>
                  <td className="px-3 py-2 font-mono text-zinc-400">{task.type}</td>
                  <td className="px-3 py-2 text-zinc-200">
                    {task.description}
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
                <td colSpan={6} className="px-3 py-6 text-center text-zinc-500">
                  {t.empty}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function isUnfinished(task: TaskRow) {
  return task.state === "pending" || task.state === "running";
}

/** Map a text-generation task to the live stream key its worker publishes to. */
function taskStreamKey(task: TaskRow, projectId: string): string | null {
  const id = task.relatedObject?.id;
  switch (task.type) {
    case "chapter_writing":
      return id ? `chapter:${id}` : null;
    case "story_bible_generation":
      return id ? `bible:${id}` : null;
    case "chapter_outline_generation":
      return id ? `outline:${id}` : null;
    case "chapter_event_extraction":
      return id ? `events:${id}` : null;
    case "asset_extraction":
      return `assets:${projectId}`;
    default:
      return null;
  }
}

/** A live preview row shown beneath a running long-text task in the queue. */
function TaskLiveStream({ projectId, task }: { projectId: string; task: TaskRow }) {
  const stream = useGenerationStream(taskStreamKey(task, projectId));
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

function StateChip({ state }: { state: string }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    pending: "bg-zinc-700 text-zinc-300",
    running: "bg-blue-900 text-blue-300",
    succeeded: "bg-emerald-900 text-emerald-300",
    failed: "bg-red-900 text-red-300",
    cancelled: "bg-zinc-800 text-zinc-500",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.pending}`}>{label}</span>;
}
