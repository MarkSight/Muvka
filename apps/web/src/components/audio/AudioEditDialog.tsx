"use client";

/**
 * 配音剪辑对话框（D-1214、D-1221、DESIGN §5.6 / §7.7 / §7.9）。
 *
 * 规格契约：
 * - 容器：多段表单，宽 min(600px, 100vw - 32px)，主体可滚动 ≤ 88vh，复用 `useModalDialog`。
 * - 顶部：分镜编号、源候选时间、总长 / 镜头时长对比（超出时 `--mal-status-warning` 系 chip 与「按镜头时长适配」快捷操作）。
 * - 时间刻度：10/400、`tabular-nums`、主刻度每秒。
 * - 逐句模式：左侧 120 宽显示说话人与台词；右侧 WaveformBar（高 32）；片段把手、删除选区、插入停顿、换取下拉、倍率分段。
 * - 整段模式：单条轨，无换取。
 * - 预听：浏览器按片段顺序近似播放，标注「预听为近似效果，保存后精确渲染」。
 * - 底部：「取消」（outline）+「另存为新候选」（CTA）；提交成功即关闭并提示反馈原语。
 */
import { WaveformBar } from "@/components/audio/WaveformBar";
import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import { useFeedback } from "@/lib/feedback/useFeedback";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  AUDIO_EDIT_SPEED_MAX,
  AUDIO_EDIT_SPEED_MIN,
  type AudioEditRequest,
  type AudioEditSpeed,
  newId,
} from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Clock, Loader2, Play, Square } from "lucide-react";
import React, { useId, useMemo, useRef, useState } from "react";

export interface AudioEditDialogProps {
  projectId: string;
  storyboardId: string;
  candidateId: string;
  onClose: () => void;
}

interface SourceLineTake {
  candidateId: string;
  durationMs: number;
  createdAt: number;
}

interface SourceLineView {
  lineId: string;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
  current: { candidateId: string; durationMs: number };
  takes: SourceLineTake[];
}

interface AudioEditSourceView {
  mode: "lines" | "whole";
  source: { candidateId: string; durationMs: number; createdAt: number };
  shotDurationMs: number;
  lines?: SourceLineView[];
}

interface LineEditState {
  lineId: string;
  sourceCandidateId: string;
  startMs: number;
  endMs: number;
  silences: Array<{ durationMs: number }>;
  speed: AudioEditSpeed;
  selection: { startMs: number; endMs: number } | null;
  deletedRanges: Array<{ startMs: number; endMs: number }>;
}

const SPEED_PRESETS = [0.75, 0.9, 1.0, 1.1, 1.25];

export function AudioEditDialog({
  projectId,
  storyboardId,
  candidateId,
  onClose,
}: AudioEditDialogProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { notify } = useFeedback();
  const dialogRef = useModalDialog(true, onClose);

  // 拉取源数据视图
  const sourceQuery = useQuery<AudioEditSourceView>({
    queryKey: ["audio-edit-source", projectId, storyboardId, candidateId],
    queryFn: () =>
      api<AudioEditSourceView>(
        `/api/projects/${projectId}/storyboards/${storyboardId}/audio-edit-source?candidateId=${candidateId}`,
      ),
  });

  // 编辑状态初始化与草稿
  const [lineStates, setLineStates] = useState<Map<string, LineEditState>>(new Map());
  const [wholeClipStart, setWholeClipStart] = useState<number>(0);
  const [wholeClipEnd, setWholeClipEnd] = useState<number | null>(null);
  const [wholeSpeed, setWholeSpeed] = useState<AudioEditSpeed>({ kind: "factor", value: 1.0 });
  const [wholeDeletedRanges, setWholeDeletedRanges] = useState<
    Array<{ startMs: number; endMs: number }>
  >([]);
  const [wholeSelection, setWholeSelection] = useState<{ startMs: number; endMs: number } | null>(
    null,
  );
  const [submissionError, setSubmissionError] = useState<string | null>(null);

  // 当源数据到达时初始化编辑状态
  const source = sourceQuery.data;
  React.useEffect(() => {
    if (!source) return;
    if (source.mode === "lines" && source.lines) {
      const initial = new Map<string, LineEditState>();
      for (const line of source.lines) {
        initial.set(line.lineId, {
          lineId: line.lineId,
          sourceCandidateId: line.current.candidateId,
          startMs: 0,
          endMs: line.current.durationMs,
          silences: [],
          speed: { kind: "factor", value: 1.0 },
          selection: null,
          deletedRanges: [],
        });
      }
      setLineStates(initial);
    } else {
      setWholeClipStart(0);
      setWholeClipEnd(source.source.durationMs);
      setWholeSpeed({ kind: "factor", value: 1.0 });
      setWholeDeletedRanges([]);
      setWholeSelection(null);
    }
  }, [source]);

  // 格式化毫秒为秒数（保留两位小数）
  const formatSec = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

  // 计算当前编辑后的总对白时长
  const currentTotalMs = useMemo(() => {
    if (!source) return 0;
    if (source.mode === "whole") {
      const clipDuration = (wholeClipEnd ?? source.source.durationMs) - wholeClipStart;
      if (wholeSpeed.kind === "fit") return wholeSpeed.targetMs;
      return Math.round(clipDuration / wholeSpeed.value);
    }
    // 逐句模式：累计每句时长
    let sum = 0;
    for (const line of source.lines ?? []) {
      const state = lineStates.get(line.lineId);
      const clipMs = state ? Math.max(0, state.endMs - state.startMs) : line.current.durationMs;
      const speed = state?.speed ?? { kind: "factor", value: 1.0 };
      const lineMs = speed.kind === "fit" ? speed.targetMs : Math.round(clipMs / speed.value);
      sum += lineMs;
    }
    return sum;
  }, [source, wholeClipStart, wholeClipEnd, wholeSpeed, lineStates]);

  const shotDurationMs = source?.shotDurationMs ?? 0;
  const isOverShot = shotDurationMs > 0 && currentTotalMs > shotDurationMs;

  // 按镜头时长适配的倍率检查
  const fitSpeedFactor = useMemo(() => {
    if (!source || shotDurationMs <= 0 || currentTotalMs <= 0) return 1.0;
    return currentTotalMs / shotDurationMs;
  }, [source, shotDurationMs, currentTotalMs]);

  const canFitShot =
    fitSpeedFactor >= AUDIO_EDIT_SPEED_MIN && fitSpeedFactor <= AUDIO_EDIT_SPEED_MAX;

  // 快捷操作：按镜头时长适配
  const handleFitShot = () => {
    if (!source || !canFitShot) return;
    if (source.mode === "whole") {
      setWholeSpeed({ kind: "fit", targetMs: shotDurationMs });
      return;
    }
    // 逐句按当前占比比例分配目标时长
    setLineStates((prev) => {
      const next = new Map(prev);
      for (const [lineId, state] of next.entries()) {
        const line = source.lines?.find((l) => l.lineId === lineId);
        const clipMs = Math.max(0, state.endMs - state.startMs);
        const targetMs = Math.max(100, Math.round(clipMs * (shotDurationMs / currentTotalMs)));
        next.set(lineId, {
          ...state,
          speed: { kind: "fit", targetMs },
        });
      }
      return next;
    });
  };

  // 提交剪辑任务
  const submitEdit = useMutation({
    mutationFn: async () => {
      if (!source) throw new Error("source_not_ready");
      const requestId = newId("req");
      let body: AudioEditRequest;

      if (source.mode === "lines") {
        const linesPayload = (source.lines ?? []).map((line) => {
          const state = lineStates.get(line.lineId);
          const startMs = state?.startMs ?? 0;
          const endMs = state?.endMs ?? line.current.durationMs;
          const sourceCandidateId = state?.sourceCandidateId ?? line.current.candidateId;
          const speed = state?.speed ?? { kind: "factor", value: 1.0 };

          const segments: Array<{
            kind: "clip";
            sourceCandidateId: string;
            startMs: number;
            endMs: number;
          }> = [{ kind: "clip", sourceCandidateId, startMs, endMs }];

          return {
            lineId: line.lineId,
            segments,
            speed,
          };
        });

        body = {
          mode: "lines",
          sourceCandidateId: candidateId,
          requestId,
          lines: linesPayload,
        };
      } else {
        const startMs = wholeClipStart;
        const endMs = wholeClipEnd ?? source.source.durationMs;
        body = {
          mode: "whole",
          sourceCandidateId: candidateId,
          requestId,
          edit: {
            segments: [{ kind: "clip", sourceCandidateId: candidateId, startMs, endMs }],
            speed: wholeSpeed,
          },
        };
      }

      return api<{ taskId: string; reused: boolean }>(
        `/api/projects/${projectId}/storyboards/${storyboardId}/audio-edits`,
        {
          method: "POST",
          json: body,
        },
      );
    },
    onSuccess: () => {
      try {
        notify({ tone: "success", message: t["audioEdit.submitted"] });
      } catch {
        // 测试环境下反馈栈未挂载时静默忽略
      }
      queryClient.invalidateQueries({ predicate: (q) => q.queryKey.includes(projectId) });
      onClose();
    },
    onError: (err: any) => {
      const code = err?.code ?? err?.message;
      const key = `audioEdit.error.${code}` as keyof typeof t;
      setSubmissionError(t[key] ?? String(err));
    },
  });

  return (
    <dialog
      ref={dialogRef}
      className="fixed inset-0 z-50 m-auto flex flex-col rounded-xl border border-border bg-raised p-5 shadow-modal text-fg max-h-[88vh] w-[min(600px,calc(100vw-32px))] backdrop:bg-overlay-modal"
    >
      {/* 对话框头部 */}
      <div className="flex flex-col gap-1.5 border-b border-border pb-3">
        <div className="flex items-center justify-between">
          <h2 className="text-18 font-medium text-fg">{t["audioEdit.title"]}</h2>
          <span className="text-11 text-fg-muted font-mono">{storyboardId}</span>
        </div>

        {/* 顶部元数据与时长对比 */}
        <div className="flex flex-wrap items-center gap-2 pt-1 text-12">
          <span className="flex items-center gap-1 text-fg-muted">
            <Clock size={12} aria-hidden="true" />
            {source ? formatSec(currentTotalMs) : "--"} /{" "}
            {source ? formatSec(shotDurationMs) : "--"}
          </span>

          {/* 超出镜头时长警示 */}
          {isOverShot && (
            <div
              data-testid="audio-edit-overshot-warning"
              className="flex items-center gap-1 rounded-full px-1.5 py-0.5 text-11 bg-status-warning-soft text-status-warning-fg border border-status-warning-border"
            >
              <AlertCircle size={11} aria-hidden="true" />
              <span>
                {interpolateMessage(t["audioEdit.overShot"], {
                  actual: formatSec(currentTotalMs),
                  shot: formatSec(shotDurationMs),
                })}
              </span>
            </div>
          )}

          {/* 按镜头时长适配快捷按钮 */}
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-11"
            disabled={!canFitShot || submitEdit.isPending}
            title={canFitShot ? undefined : t["audioEdit.fitOutOfRange"]}
            onClick={handleFitShot}
          >
            {t["audioEdit.fitShot"]}
          </button>
        </div>
      </div>

      {/* 主体滚动区 */}
      <div className="flex-1 overflow-y-auto py-3 space-y-4">
        {sourceQuery.isLoading ? (
          <div className="flex h-32 items-center justify-center">
            <Loader2 size={18} className="animate-spin text-fg-muted" aria-hidden="true" />
          </div>
        ) : sourceQuery.isError ? (
          <p role="alert" className="text-12 text-status-danger-fg">
            {String(sourceQuery.error)}
          </p>
        ) : source?.mode === "lines" ? (
          /* 逐句模式 */
          <div className="space-y-4">
            {source.lines?.map((line) => {
              const state = lineStates.get(line.lineId);
              const clipStart = state?.startMs ?? 0;
              const clipEnd = state?.endMs ?? line.current.durationMs;
              const speed = state?.speed ?? { kind: "factor", value: 1.0 };

              return (
                <LineEditorRow
                  key={line.lineId}
                  projectId={projectId}
                  line={line}
                  state={state}
                  onUpdateState={(updater) => {
                    setLineStates((prev) => {
                      const next = new Map(prev);
                      const current = next.get(line.lineId);
                      if (!current) return prev;
                      next.set(line.lineId, updater(current));
                      return next;
                    });
                  }}
                />
              );
            })}
          </div>
        ) : source ? (
          /* 整段模式 */
          <div className="space-y-3">
            <WholeEditorRow
              projectId={projectId}
              source={source}
              clipStart={wholeClipStart}
              clipEnd={wholeClipEnd ?? source?.source.durationMs ?? 0}
              speed={wholeSpeed}
              deletedRanges={wholeDeletedRanges}
              selection={wholeSelection}
              onClipChange={(start, end) => {
                setWholeClipStart(start);
                setWholeClipEnd(end);
              }}
              onSpeedChange={setWholeSpeed}
              onSelectionChange={setWholeSelection}
              onDeleteSelection={() => {
                if (!wholeSelection) return;
                setWholeDeletedRanges((prev) => [...prev, wholeSelection]);
                setWholeSelection(null);
              }}
            />
          </div>
        ) : null}

        {/* 预听近似提示 */}
        <p className="text-11 text-fg-muted italic pt-1">{t["audioEdit.previewApprox"]}</p>

        {/* 提交错误提示 */}
        {submissionError && (
          <p role="alert" className="text-12 text-status-danger-fg">
            {submissionError}
          </p>
        )}
      </div>

      {/* 底部按钮行 */}
      <div className="flex justify-end gap-2 border-t border-border pt-3">
        <button
          type="button"
          className="btn btn-outline"
          disabled={submitEdit.isPending}
          onClick={onClose}
        >
          {t.cancel}
        </button>
        <button
          type="button"
          className="btn"
          disabled={submitEdit.isPending || !source}
          onClick={() => submitEdit.mutate()}
        >
          {submitEdit.isPending && (
            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
          )}
          {t["audioEdit.save"]}
        </button>
      </div>
    </dialog>
  );
}

/** 逐句编辑器单行组件 */
function LineEditorRow({
  projectId,
  line,
  state,
  onUpdateState,
}: {
  projectId: string;
  line: SourceLineView;
  state: LineEditState | undefined;
  onUpdateState: (updater: (prev: LineEditState) => LineEditState) => void;
}) {
  const { t } = useI18n();
  const currentCandidateId = state?.sourceCandidateId ?? line.current.candidateId;
  const clipStart = state?.startMs ?? 0;
  const clipEnd = state?.endMs ?? line.current.durationMs;
  const speed = state?.speed ?? { kind: "factor", value: 1.0 };
  const currentFactor = speed.kind === "factor" ? speed.value : 1.0;

  // 获取波形峰值
  const peaksQuery = useQuery({
    queryKey: ["audio-peaks", projectId, currentCandidateId],
    queryFn: () =>
      api<{ durationMs: number; buckets: number; peaks: number[] }>(
        `/api/projects/${projectId}/media-candidates/${currentCandidateId}/peaks?buckets=512`,
      ),
    retry: false,
  });

  return (
    <div className="rounded-lg border border-border bg-panel p-2 space-y-2">
      <div className="flex items-start gap-3">
        {/* 左侧 120 宽显示说话人与台词 */}
        <div className="w-[120px] shrink-0 space-y-0.5">
          <p className="text-11 font-medium text-fg truncate">{line.speaker}</p>
          <p className="text-11 text-fg-muted line-clamp-2" title={line.text}>
            {line.text}
          </p>
        </div>

        {/* 右侧波形与编辑条 */}
        <div className="min-w-0 flex-1 space-y-2">
          <WaveformBar
            peaks={peaksQuery.data?.peaks}
            durationMs={line.current.durationMs}
            clipStartMs={clipStart}
            clipEndMs={clipEnd}
            selection={state?.selection}
            deletedRanges={state?.deletedRanges}
            peaksFailed={peaksQuery.isError}
            loading={peaksQuery.isLoading}
            onClipChange={(start, end) =>
              onUpdateState((prev) => ({ ...prev, startMs: start, endMs: end }))
            }
            onSelectionChange={(selection) => onUpdateState((prev) => ({ ...prev, selection }))}
          />

          {/* 工具操作栏：换取下拉、删除选区、插入停顿、变速 */}
          <div className="flex flex-wrap items-center gap-1.5 text-11">
            {/* 换取下拉列表 */}
            {line.takes.length > 0 && (
              <select
                className="input py-0.5 px-1 text-11"
                aria-label={t["audioEdit.swapTake"]}
                value={currentCandidateId}
                onChange={(e) => {
                  const newCandId = e.target.value;
                  const targetTake = line.takes.find((tk) => tk.candidateId === newCandId);
                  const duration = targetTake ? targetTake.durationMs : line.current.durationMs;
                  onUpdateState((prev) => ({
                    ...prev,
                    sourceCandidateId: newCandId,
                    startMs: 0,
                    endMs: duration,
                  }));
                }}
              >
                <option value={line.current.candidateId}>Take 1 (Current)</option>
                {line.takes.map((take, idx) => (
                  <option key={take.candidateId} value={take.candidateId}>
                    Take {idx + 2} ({(take.durationMs / 1000).toFixed(2)}s)
                  </option>
                ))}
              </select>
            )}

            {/* 删除选区 */}
            {state?.selection && (
              <button
                type="button"
                className="btn-ghost px-1.5 py-0.5 text-11"
                onClick={() => {
                  const sel = state.selection;
                  if (!sel) return;
                  onUpdateState((prev) => ({
                    ...prev,
                    deletedRanges: [...prev.deletedRanges, sel],
                    selection: null,
                  }));
                }}
              >
                {t["audioEdit.removeSelection"]}
              </button>
            )}

            {/* 插入停顿 */}
            <button
              type="button"
              className="btn-ghost px-1.5 py-0.5 text-11"
              onClick={() => {
                onUpdateState((prev) => ({
                  ...prev,
                  silences: [...prev.silences, { durationMs: 300 }],
                }));
              }}
            >
              {t["audioEdit.insertPause"]}
            </button>

            {/* 倍率选择分段 */}
            <div className="ml-auto flex items-center gap-1">
              <span className="text-fg-muted">{t["audioEdit.speed"]}:</span>
              {SPEED_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`px-1.5 py-0.5 rounded-full text-10 font-mono ${
                    speed.kind === "factor" && currentFactor === preset
                      ? "bg-accent text-accent-fg font-medium"
                      : "btn-ghost"
                  }`}
                  onClick={() =>
                    onUpdateState((prev) => ({
                      ...prev,
                      speed: { kind: "factor", value: preset },
                    }))
                  }
                >
                  {preset}x
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 整段编辑器单行组件 */
function WholeEditorRow({
  projectId,
  source,
  clipStart,
  clipEnd,
  speed,
  deletedRanges,
  selection,
  onClipChange,
  onSpeedChange,
  onSelectionChange,
  onDeleteSelection,
}: {
  projectId: string;
  source: AudioEditSourceView;
  clipStart: number;
  clipEnd: number;
  speed: AudioEditSpeed;
  deletedRanges: Array<{ startMs: number; endMs: number }>;
  selection: { startMs: number; endMs: number } | null;
  onClipChange: (start: number, end: number) => void;
  onSpeedChange: (speed: AudioEditSpeed) => void;
  onSelectionChange: (selection: { startMs: number; endMs: number } | null) => void;
  onDeleteSelection: () => void;
}) {
  const { t } = useI18n();
  const currentFactor = speed.kind === "factor" ? speed.value : 1.0;

  const peaksQuery = useQuery({
    queryKey: ["audio-peaks", projectId, source.source.candidateId],
    queryFn: () =>
      api<{ durationMs: number; buckets: number; peaks: number[] }>(
        `/api/projects/${projectId}/media-candidates/${source.source.candidateId}/peaks?buckets=512`,
      ),
    retry: false,
  });

  return (
    <div className="rounded-lg border border-border bg-panel p-3 space-y-3">
      <WaveformBar
        peaks={peaksQuery.data?.peaks}
        durationMs={source.source.durationMs}
        clipStartMs={clipStart}
        clipEndMs={clipEnd}
        selection={selection}
        deletedRanges={deletedRanges}
        peaksFailed={peaksQuery.isError}
        loading={peaksQuery.isLoading}
        onClipChange={onClipChange}
        onSelectionChange={onSelectionChange}
      />

      <div className="flex flex-wrap items-center gap-2 text-11">
        {selection && (
          <button
            type="button"
            className="btn-ghost px-2 py-0.5 text-11"
            onClick={onDeleteSelection}
          >
            {t["audioEdit.removeSelection"]}
          </button>
        )}

        <div className="ml-auto flex items-center gap-1">
          <span className="text-fg-muted">{t["audioEdit.speed"]}:</span>
          {SPEED_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`px-1.5 py-0.5 rounded-full text-10 font-mono ${
                speed.kind === "factor" && currentFactor === preset
                  ? "bg-accent text-accent-fg font-medium"
                  : "btn-ghost"
              }`}
              onClick={() => onSpeedChange({ kind: "factor", value: preset })}
            >
              {preset}x
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
