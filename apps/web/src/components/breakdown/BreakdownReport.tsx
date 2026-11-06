"use client";

/**
 * 参考片拉片报告主组件（D-807）：
 * 头部（标题、时长、StateChip、阶段进度、已用时、停止 / 继续 / 删除 / 作为参考）、
 * 节奏卡片（镜头数、平均/中位镜头时长、每分钟切数、小结文本）、
 * 镜头表（BreakdownShotTable）。
 *
 * 数据通道：拉片详情页面或测试夹具 → 本组件。
 * 鲁棒性：支持真实路由字段与测试简写字段（segmentsDone/done、dialogueLines/dialogue）；
 * 运行中明确展示「正在拉片…」与进度（如 3/12）；台词未识别时镜头行均显示「未识别」。
 */

import { StateChip } from "@/components/StateChip";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { AlertCircle, Clock, Film, Play, RotateCcw, Square, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { BreakdownApplyDialog } from "./BreakdownApplyDialog";
import { BreakdownShotTable, type ShotRowData } from "./BreakdownShotTable";

export interface BreakdownReportProps {
  breakdown: {
    id?: string;
    projectId?: string;
    title: string;
    state: string;
    phase?: string;
    dialogue?: {
      state: string;
      reason?: string;
      linesCount?: number;
    };
    progress?: {
      segmentsDone?: number;
      segmentsTotal?: number;
      shotsDone?: number;
      shotsTotal?: number;
      done?: number;
      total?: number;
    };
    rhythm?: {
      shotCount?: number;
      meanShotMs?: number;
      medianShotMs?: number;
      cutsPerMinute?: number;
      summary?: string;
      notes?: string;
    } | null;
    sourceFacts?: {
      durationMs?: number;
      width?: number;
      height?: number;
      fps?: number;
      hasAudio?: boolean;
    } | null;
    sourceUrl?: string;
    createdAt?: number;
    failureCode?: string | null;
  };
  shots: ShotRowData[];
  projectId?: string;
  onDelete?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  onRetryDialogue?: () => void;
}

function formatDurationSeconds(ms: number | undefined): string {
  if (ms == null || Number.isNaN(ms)) return "—";
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

export function BreakdownReport({
  breakdown,
  shots,
  projectId = breakdown.projectId ?? "",
  onDelete,
  onResume,
  onStop,
  onRetryDialogue,
}: BreakdownReportProps) {
  const { t } = useI18n();
  const [showApplyDialog, setShowApplyDialog] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  // 进度数字提取（兼容 segmentsDone / done）
  const progress = breakdown.progress;
  const done = progress?.segmentsDone ?? progress?.shotsDone ?? progress?.done ?? 0;
  const total = progress?.segmentsTotal ?? progress?.shotsTotal ?? progress?.total ?? 0;

  // 节奏数据：优先取服务端计算的 rhythm，若无则由镜头数组计算
  const rhythmStats = useMemo(() => {
    if (breakdown.rhythm) {
      return {
        count: breakdown.rhythm.shotCount ?? shots.length,
        meanMs: breakdown.rhythm.meanShotMs,
        medianMs: breakdown.rhythm.medianShotMs,
        cpm: breakdown.rhythm.cutsPerMinute,
        summary: breakdown.rhythm.summary ?? breakdown.rhythm.notes ?? "",
      };
    }
    if (shots.length === 0) {
      return { count: 0, meanMs: undefined, medianMs: undefined, cpm: undefined, summary: "" };
    }
    const durations = shots.map((s) => Math.max(0, s.endMs - s.startMs)).sort((a, b) => a - b);
    const totalMs = durations.reduce((acc, d) => acc + d, 0);
    const meanMs = totalMs / durations.length;
    const medianMs = durations[Math.floor(durations.length / 2)];
    const totalMin = totalMs / 60000;
    const cpm = totalMin > 0 ? Number((durations.length / totalMin).toFixed(1)) : 0;
    return { count: shots.length, meanMs, medianMs, cpm, summary: "" };
  }, [breakdown.rhythm, shots]);

  const dialogueState = breakdown.dialogue?.state ?? "unrecognized";
  const isRunning = breakdown.state === "running";
  const isQueued = breakdown.state === "queued";
  const isFailed = breakdown.state === "failed";
  const isCancelled = breakdown.state === "cancelled";

  const progressLabel = useMemo(() => {
    if (!isRunning && !isQueued) return null;
    if (total > 0) {
      if (breakdown.phase === "vision") {
        return interpolateMessage(t.breakdown_progressShots, { done, total });
      }
      return `${interpolateMessage(t.breakdown_progressSegments, { done, total })} (${done}/${total})`;
    }
    return t.breakdown_running;
  }, [isRunning, isQueued, total, done, breakdown.phase, t]);

  const dialogueChipText = (() => {
    switch (dialogueState) {
      case "no_audio":
        return t.breakdown_dialogueNoAudio;
      case "pending":
        return t.breakdown_dialoguePending;
      default:
        return t.breakdown_dialogueUnrecognized;
    }
  })();

  return (
    <div className="flex h-full flex-col gap-4">
      {/* 头部信息区 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-18 font-semibold text-fg">{breakdown.title}</h1>
            <StateChip state={breakdown.state} />
            <span className="chip bg-chip text-11 text-fg-muted" title={dialogueChipText}>
              {t.breakdown_field_dialogue}: {dialogueChipText}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-12 text-fg-muted">
            {breakdown.sourceFacts?.durationMs && (
              <span className="flex items-center gap-1 font-mono tabular-nums">
                <Clock className="h-3.5 w-3.5 text-fg-subtle" />
                {formatDurationSeconds(breakdown.sourceFacts.durationMs)}
              </span>
            )}

            {isRunning && (
              <span className="flex items-center gap-1.5 font-medium text-accent">
                <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
                <span>{t.breakdown_running}</span>
                {progressLabel && <span>· {progressLabel}</span>}
              </span>
            )}
          </div>
        </div>

        {/* 头部操作按钮 */}
        <div className="flex items-center gap-2">
          {shots.length > 0 && projectId && breakdown.id && (
            <button
              type="button"
              onClick={() => setShowApplyDialog(true)}
              className="button-primary px-3 py-1.5 text-12 font-medium"
            >
              {t.breakdown_useAsReference}
            </button>
          )}

          {dialogueState === "failed" && onRetryDialogue && (
            <button
              type="button"
              onClick={onRetryDialogue}
              className="button-secondary px-3 py-1.5 text-12"
            >
              {t.breakdown_dialogueRetry}
            </button>
          )}

          {(isFailed || isCancelled) && onResume && (
            <button
              type="button"
              onClick={onResume}
              className="button-secondary flex items-center gap-1 px-3 py-1.5 text-12"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t.breakdown_resume}</span>
            </button>
          )}

          {(isRunning || isQueued) && onStop && (
            <button
              type="button"
              onClick={onStop}
              className="button-secondary flex items-center gap-1 px-3 py-1.5 text-12"
            >
              <Square className="h-3.5 w-3.5" />
              <span>{t.breakdown_stop}</span>
            </button>
          )}

          {onDelete && (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              className="button-secondary flex items-center gap-1 px-3 py-1.5 text-12 text-status-danger-fg hover:bg-status-danger-soft"
              aria-label={t.breakdown_delete}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t.breakdown_delete}</span>
            </button>
          )}
        </div>
      </div>

      {/* 节奏卡片 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="panel border border-line bg-panel p-3">
          <p className="text-11 text-fg-subtle">{t.breakdown_shotCount}</p>
          <p className="mt-1 text-18 font-semibold tabular-nums text-fg">{rhythmStats.count}</p>
        </div>

        <div className="panel border border-line bg-panel p-3">
          <p className="text-11 text-fg-subtle">{t.breakdown_meanShot}</p>
          <p className="mt-1 text-18 font-semibold tabular-nums text-fg">
            {formatDurationSeconds(rhythmStats.meanMs)}
          </p>
        </div>

        <div className="panel border border-line bg-panel p-3">
          <p className="text-11 text-fg-subtle">{t.breakdown_medianShot}</p>
          <p className="mt-1 text-18 font-semibold tabular-nums text-fg">
            {formatDurationSeconds(rhythmStats.medianMs)}
          </p>
        </div>

        <div className="panel border border-line bg-panel p-3">
          <p className="text-11 text-fg-subtle">{t.breakdown_cutsPerMinute}</p>
          <p className="mt-1 text-18 font-semibold tabular-nums text-fg">
            {rhythmStats.cpm != null ? rhythmStats.cpm : "—"}
          </p>
        </div>
      </div>

      {rhythmStats.summary && (
        <div className="panel border border-line bg-panel p-3 text-12 text-fg-muted">
          <p className="font-medium text-fg">{t.breakdown_rhythm}</p>
          <p className="mt-1">{rhythmStats.summary}</p>
        </div>
      )}

      {/* 镜头表格 */}
      <BreakdownShotTable
        shots={shots}
        dialogueState={dialogueState}
        sourceUrl={breakdown.sourceUrl}
        projectId={projectId}
      />

      {/* 应用到分镜对话框 */}
      {showApplyDialog && breakdown.id && projectId && (
        <BreakdownApplyDialog
          projectId={projectId}
          breakdownId={breakdown.id}
          shots={shots}
          isOpen={showApplyDialog}
          onClose={() => setShowApplyDialog(false)}
        />
      )}

      {/* 删除确认对话框 */}
      {showDeleteConfirm && (
        <dialog
          open
          className="modal-surface w-full max-w-md rounded-xl border border-line bg-panel p-6 text-fg backdrop:bg-black/50"
        >
          <h3 className="text-16 font-semibold">{t.breakdown_delete}</h3>
          <p className="mt-2 text-13 text-fg-muted">
            {interpolateMessage(t.breakdown_deleteConfirm, { count: shots.length })}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(false)}
              className="button-secondary px-3 py-1.5 text-12"
            >
              {t.cancel}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowDeleteConfirm(false);
                onDelete?.();
              }}
              className="button-primary bg-status-danger-fg px-3 py-1.5 text-12 text-fg-inverse hover:opacity-90"
            >
              {t.delete}
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
}
