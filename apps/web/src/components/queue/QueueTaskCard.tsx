"use client";

import { StateChip } from "@/components/StateChip";
import { TaskFailureDetails, TaskMetadata } from "@/components/TaskMetadata";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
import type { TaskRow } from "@/lib/client/taskQueueStore";
import { taskStreamKey } from "@/lib/client/taskStreamKey";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskType } from "@markartland/shared";
import {
  Box,
  FileText,
  Image as ImageIcon,
  Loader2,
  type LucideIcon,
  Music2,
  Sparkles,
  Trash2,
  Video,
} from "lucide-react";
import React, { useEffect, useRef, useState } from "react";

export type QueueTask = TaskRow & {
  thumbnailPath?: string | null;
};

export type QueueTaskAction = "cancel" | "retry" | "delete" | null;

export interface QueueTaskCardProps {
  task: QueueTask;
  onCancel?: (task: QueueTask) => void;
  onRetry?: (task: QueueTask) => void;
  onDelete?: (task: QueueTask) => void;
  onNavigate?: (task: QueueTask) => void;
  pendingAction?: QueueTaskAction;
}

export function getTaskNavigationPath(
  task: Pick<QueueTask, "projectId" | "relatedObject" | "payload">,
): string | null {
  return taskNavigationPath(task.projectId, task.relatedObject, task.payload);
}

export function formatTaskDuration(
  task: Pick<QueueTask, "startTime" | "endTime">,
  now = Date.now(),
): string | null {
  if (task.startTime === null) return null;

  const endTime = task.endTime ?? now;
  const totalSeconds = Math.max(0, Math.floor((endTime - task.startTime) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function getTaskIcon(task: Pick<QueueTask, "type" | "relatedObject">): LucideIcon {
  const kind = task.relatedObject?.kind ?? "";
  const type = task.type as TaskType;
  if (kind.includes("video") || type.includes("video")) return Video;
  if (kind.includes("audio") || type.includes("audio") || type.includes("tts")) return Music2;
  if (kind.includes("asset") || type.includes("image")) return ImageIcon;
  if (
    kind === "novel" ||
    kind === "chapter" ||
    kind === "script_episode" ||
    type.includes("chapter") ||
    type.includes("document")
  ) {
    return FileText;
  }
  if (kind === "storyboard" || kind === "storyboard_image") return Sparkles;
  if (type.includes("generation") || type.includes("extraction")) return Sparkles;
  return Box;
}

export function QueueTaskCard({
  task,
  onCancel,
  onRetry,
  onDelete,
  onNavigate,
  pendingAction = null,
}: QueueTaskCardProps) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [failedThumbnailPath, setFailedThumbnailPath] = useState<string | null>(null);
  const stream = useGenerationStream(taskStreamKey(task));

  useEffect(() => {
    if (task.startTime === null || task.endTime !== null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [task.endTime, task.startTime]);

  const duration = formatTaskDuration(task, now);
  const navigationPath = getTaskNavigationPath(task);
  const Icon = getTaskIcon(task);
  const isUnfinished = task.state === "pending" || task.state === "running";
  const imageFailed = task.thumbnailPath !== null && task.thumbnailPath === failedThumbnailPath;
  const showThumbnail = Boolean(task.thumbnailPath) && !imageFailed;

  return (
    <article
      className="flex gap-3 rounded-lg border border-edge bg-surface/70 p-3"
      data-task-id={task.id}
    >
      <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-edge bg-panel text-zinc-500">
        {showThumbnail ? (
          <img
            src={task.thumbnailPath ?? undefined}
            alt={
              taskDescription(t, task) ||
              (t as Record<string, string>)[`taskType_${task.type}`] ||
              task.type
            }
            className="h-full w-full object-cover"
            onError={() => setFailedThumbnailPath(task.thumbnailPath ?? null)}
          />
        ) : (
          <Icon aria-hidden size={24} />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-zinc-300">
            {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
          </span>
          <StateChip state={task.state} error={task.failureReason} showSpinner />
          {duration !== null && <span className="ml-auto text-xs text-zinc-500">{duration}</span>}
        </div>
        <p className="line-clamp-2 text-sm text-zinc-200">{taskDescription(t, task)}</p>
        {task.failureReason && <TaskFailureDetails reason={task.failureReason} />}
        {stream && isStreaming(stream) && stream.text.length > 0 && (
          <StreamingTail text={stream.text} />
        )}
        <TaskMetadata task={task} />
      </div>

      <div className="flex shrink-0 flex-wrap content-start justify-end gap-1">
        {isUnfinished && onCancel && (
          <button
            type="button"
            className="btn-ghost inline-flex items-center gap-1 px-2 py-1 text-xs"
            disabled={pendingAction !== null}
            onClick={() => onCancel(task)}
          >
            {pendingAction === "cancel" ? <Loader2 size={12} className="animate-spin" /> : null}
            {t.queueCancel}
          </button>
        )}
        {task.state === "failed" && onRetry && (
          <button
            type="button"
            className="btn-ghost inline-flex items-center gap-1 px-2 py-1 text-xs"
            disabled={pendingAction !== null}
            onClick={() => onRetry(task)}
          >
            {pendingAction === "retry" ? <Loader2 size={12} className="animate-spin" /> : null}
            {t.queueRetry}
          </button>
        )}
        {task.state === "failed" && onDelete && (
          <button
            type="button"
            className="btn-ghost inline-flex items-center px-2 py-1 text-xs text-red-400 hover:text-red-300"
            disabled={pendingAction !== null}
            aria-label={t.queueDelete}
            title={t.queueDelete}
            onClick={() => onDelete(task)}
          >
            {pendingAction === "delete" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Trash2 size={13} aria-hidden />
            )}
          </button>
        )}
        {navigationPath && onNavigate && (
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-xs"
            disabled={pendingAction !== null}
            onClick={() => onNavigate(task)}
          >
            {t.queueView}
          </button>
        )}
      </div>
    </article>
  );
}

/**
 * Read-only tail of a task's live generation stream: fixed to 3 lines and
 * auto-scrolled to the bottom so it always shows the most recent output,
 * without growing the card's width or height as more text arrives.
 */
function StreamingTail({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: text intentionally triggers the re-scroll without being read.
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div
      ref={ref}
      className="h-[3.6em] overflow-y-auto whitespace-pre-wrap break-words rounded border border-edge bg-panel/60 px-2 py-1 font-mono text-[11px] leading-[1.2em] text-zinc-400"
    >
      {text}
    </div>
  );
}
