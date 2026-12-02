"use client";

import { SkeletonGenerationActivity } from "../SkeletonGenerationActivity";
import { useRetryGuard } from "./useRetryGuard";

/**
 * 队列里的一张任务卡：图标或缩略图、类型与状态 chip、描述、失败原因、实时流尾部、元数据与行级动作。
 *
 * 数据通道：任务行由 `useTaskQueue` 的调用方传入；实时流经 `useGenerationStream(task.state === "running" ? taskStreamKey(task) : null)`
 * 订阅——流只是实时反馈，任务行与数据库才是事实来源。
 * 状态：`pending` / `running` 给取消，`failed` 给重试与删除，有可跳转路径才给「查看」；所有按钮在
 * `pendingAction` 非空时禁用。
 * 时间：`startTime` / `endTime` 是 epoch 毫秒，`endTime` 为 null 时按当前时间累计；`startTime` 为 null
 * （还没开始）不显示时长。
 * 边界：动作只回调，不发请求，也不解释任务类型的业务含义。
 * 布局：卡片自适应宽度，无断点分叉。
 */

import { resolveMediaSrc } from "@/components/MediaPreview";
import { StateChip } from "@/components/StateChip";
import { TaskFailureDetails, TaskMetadata } from "@/components/TaskMetadata";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { retryActionLabel, retryKindOf } from "@/lib/client/retryPolicy";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
import type { TaskRow } from "@/lib/client/taskQueueStore";
import { taskStreamKey } from "@/lib/client/taskStreamKey";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskType } from "@muvka/shared";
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

/** 队列视图里的任务行：比 `TaskRow` 多一个可选的缩略图路径。 */
export type QueueTask = TaskRow & {
  thumbnailPath?: string | null;
};

/** 单卡同一时刻只会有一个动作在跑；null 表示空闲。 */
export type QueueTaskAction = "cancel" | "retry" | "delete" | null;

/** 动作回调都可选：缺哪个就不渲染哪个按钮；`pendingAction` 只影响本卡。 */
export interface QueueTaskCardProps {
  task: QueueTask;
  onCancel?: (task: QueueTask) => void;
  onRetry?: (task: QueueTask) => void;
  onDelete?: (task: QueueTask) => void;
  onNavigate?: (task: QueueTask) => void;
  pendingAction?: QueueTaskAction;
}

/** 任务的目标页路径；未知目标类型返回 null（调用方据此不显示「查看」）。 */
export function getTaskNavigationPath(
  task: Pick<QueueTask, "projectId" | "relatedObject" | "payload">,
): string | null {
  return taskNavigationPath(task.projectId, task.relatedObject, task.payload);
}

/**
 * 把任务时长格式化成 `h m s` / `m s` / `s`。
 *
 * 输入是 epoch 毫秒；`startTime` 为 null（还没开始）返回 null，`endTime` 为 null 时用 `now` 累计，
 * 负值截断到 0。秒向下取整，所以运行中的卡片每秒刷新一次也只会跳整秒。
 */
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

/**
 * 按目标种类与任务类型挑图标。
 *
 * 判定顺序即优先级：视频 > 音频 / TTS > 图片 / 资产 > 文档类 > 分镜 > 其他生成与抽取；都不匹配时用
 * 通用方框。只匹配类型名的子串（如 `image` / `video`），所以新增任务类型会自动落到最接近的一组。
 */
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

/**
 * 渲染一张任务卡。
 *
 * `pendingAction` 只用来禁用本卡按钮并显示对应的 spinner；缩略图加载失败会退回图标且不重试；
 * 实时流只在「正在流式且已有文本」时出现。
 */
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
  const stream = useGenerationStream(task.state === "running" ? taskStreamKey(task) : null);

  useEffect(() => {
    // 只有「已开始且未结束」的任务需要每秒刷新时长；其他情况不挂定时器
    if (task.startTime === null || task.endTime !== null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [task.endTime, task.startTime]);

  const duration = formatTaskDuration(task, now);
  const navigationPath = getTaskNavigationPath(task);
  const Icon = getTaskIcon(task);
  const isUnfinished = task.state === "pending" || task.state === "running";
  const retryKind = retryKindOf(task.failureReason);
  const retryGuard = useRetryGuard();
  const imageFailed = task.thumbnailPath !== null && task.thumbnailPath === failedThumbnailPath;
  // 缩略图失败就退回图标，不再重试（记录失败的那一条路径，换路径可以重试）
  const showThumbnail = Boolean(task.thumbnailPath) && !imageFailed;

  return (
    <article
      // flex-wrap：窄屏下动作列落到内容下方，而不是把内容列挤成一字宽。
      className="flex flex-wrap gap-3 rounded-xl border border-line bg-surface/70 p-3"
      data-task-id={task.id}
      data-task-state={task.state}
    >
      <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-line bg-panel text-fg-muted">
        {showThumbnail ? (
          <img
            // thumbnailPath 是项目内存储相对路径，必须经媒体路由解析；直接当 src 会按页面路径 404。
            src={resolveMediaSrc(task.projectId, task.thumbnailPath) ?? undefined}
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

      <div className="min-w-0 flex-1 basis-40 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-12 text-fg-muted">
            {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
          </span>
          <StateChip state={task.state} error={task.failureReason} showSpinner />
          {duration !== null && (
            <span className="ml-auto text-12 tabular-nums text-fg-subtle">{duration}</span>
          )}
        </div>
        <p className="line-clamp-2 break-words text-14 text-fg">{taskDescription(t, task)}</p>
        {task.failureReason && (
          <div className="min-w-0 break-words">
            <TaskFailureDetails reason={task.failureReason} />
          </div>
        )}
        {task.state === "running" &&
          stream &&
          isStreaming(stream) &&
          (taskStreamKey(task)?.startsWith("skeleton:")
            ? stream.live?.stage.taskId === task.id && (
                <>
                  <SkeletonGenerationActivity live={stream.live} active compact />
                  {stream.live.preview && <StreamingTail text={stream.live.preview} />}
                </>
              )
            : stream.text.length > 0 && <StreamingTail text={stream.text} />)}
        <TaskMetadata task={task} />
      </div>

      <div className="flex shrink-0 flex-wrap content-start justify-end gap-1 max-sm:w-full max-sm:justify-start">
        {/* 按状态收窄动作：未结束给取消，失败给重试与删除，有目标路径才给查看 */}
        {isUnfinished && onCancel && (
          <button
            type="button"
            className="btn-ghost btn-xs inline-flex items-center gap-1"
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
            className="btn-ghost btn-xs inline-flex items-center gap-1"
            disabled={pendingAction !== null}
            onClick={() => {
              // 有重复风险的重试要先确认，确认前不回调；其余类别立即放行
              void retryGuard.guard(retryKind).then((ok) => {
                if (ok) onRetry(task);
              });
            }}
          >
            {pendingAction === "retry" ? <Loader2 size={12} className="animate-spin" /> : null}
            {retryActionLabel(retryKind, t)}
          </button>
        )}
        {task.state === "failed" && onDelete && (
          <button
            type="button"
            className="btn-ghost btn-xs inline-flex items-center text-status-danger-fg"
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
            className="btn-ghost btn-xs"
            disabled={pendingAction !== null}
            onClick={() => onNavigate(task)}
          >
            {t.queueView}
          </button>
        )}
      </div>
      {retryGuard.dialog}
    </article>
  );
}

/**
 * 任务实时流的只读尾部：固定 3 行高、自动滚到底，后续文本再多也不会撑高或撑宽卡片。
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
      className="h-[3.6em] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-panel/60 px-2 py-1 font-mono text-11 text-fg-muted"
    >
      {text}
    </div>
  );
}
