/**
 * 语音输入按钮（D-813）：麦克风图标按钮，点击开始 / 停止录音，识别文本交给 `onText`，由调用方插入光标处。
 *
 * 状态呈现：空闲 / 申请权限（200 ms 后才显示 spinner）/ 录音中（running 语义色圆点 + 已用时 + aria-pressed）/
 * 识别中（spinner）/ 不可用（禁用，Tip 写明原因）/ 出错（按钮旁内联提示，5 秒后自动消失）。
 * 图标按钮同时有本地化 `aria-label` 与 `title`（DESIGN §15.4），状态变化时两者一起变；录音中 Esc 取消并丢弃。
 */
"use client";

import { type DictationState, useDictation } from "@/lib/client/dictation";
import { useI18n } from "@/lib/i18n/provider";
import { Loader2, Mic } from "lucide-react";
import { useEffect, useState } from "react";

const SPINNER_DELAY_MS = 200;
const ERROR_LIFE_MS = 5000;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** 已用时：录音中每 250 ms 刷新一次，其余状态为 0。 */
function useElapsed(state: DictationState): number {
  const startedAt = state.kind === "recording" ? state.startedAt : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === null ? 0 : now - startedAt;
}

/** 申请权限态要等 200 ms 才显示 spinner，授权很快通过时不闪烁。 */
function useDelayedFlag(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return shown;
}

export interface DictationButtonProps {
  projectId?: string;
  /** 识别出的文本；调用方负责插入光标处，不得自动提交。 */
  onText: (text: string) => void;
  /** 按钮外观类；缺省为紧凑幽灵按钮，工具条里的宿主可传自己的触发器类。 */
  className?: string;
}

export function DictationButton({ projectId, onText, className }: DictationButtonProps) {
  const { t, locale } = useI18n();
  const { state, start, stop, cancel, dismissError } = useDictation({
    projectId,
    language: locale,
    onText,
  });
  const elapsed = useElapsed(state);
  const spinnerShown = useDelayedFlag(state.kind === "requesting_permission");

  // 录音中 Esc 取消并丢弃。
  useEffect(() => {
    if (state.kind !== "recording") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.kind, cancel]);

  // 出错提示 5 秒后自动收起。
  const errorCode = state.kind === "error" ? state.code : null;
  useEffect(() => {
    if (errorCode === null) return;
    const timer = setTimeout(dismissError, ERROR_LIFE_MS);
    return () => clearTimeout(timer);
  }, [errorCode, dismissError]);

  const unavailableText: Record<string, string> = {
    insecure_context: t.dictationInsecureContext,
    unsupported: t.dictationUnsupported,
    no_model: t.dictationNoModel,
    policy_blocked: t.dictationPolicyBlocked,
  };
  const errorText: Record<string, string> = {
    mic_denied: t.dictationMicDenied,
    mic_not_found: t.dictationMicNotFound,
    mic_busy: t.dictationMicBusy,
    too_short: t.dictationTooShort,
    too_long: t.dictationTooLong,
    empty: t.dictationEmpty,
    no_audio: t.dictationNoAudio,
    failed: t.dictationFailed,
  };

  const recording = state.kind === "recording";
  const busy = state.kind === "requesting_permission" || state.kind === "transcribing";
  const unavailable = state.kind === "unavailable";
  const label = unavailable
    ? (unavailableText[state.reason] ?? t.dictationStart)
    : recording
      ? t.dictationStop
      : state.kind === "transcribing"
        ? t.dictationTranscribing
        : t.dictationStart;

  return (
    <span className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        data-dictation-state={state.kind}
        aria-label={label}
        title={label}
        aria-pressed={recording}
        aria-busy={busy}
        disabled={unavailable || busy}
        className={`inline-flex select-none items-center gap-1.5 disabled:opacity-50 ${className ?? "btn-ghost p-1.5 text-fg-muted"}`}
        onClick={() => {
          if (recording) stop();
          else void start();
        }}
      >
        {state.kind === "transcribing" || (busy && spinnerShown) ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : (
          <Mic size={14} aria-hidden="true" />
        )}
        {recording && (
          <>
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-status-running"
            />
            <span className="text-11 tabular-nums text-status-running-fg">
              {formatElapsed(elapsed)}
            </span>
            <span className="sr-only">{t.dictationRecording}</span>
          </>
        )}
        {state.kind === "transcribing" && (
          <span className="text-11">{t.dictationTranscribing}</span>
        )}
      </button>
      {errorCode !== null && (
        <span
          role="alert"
          className="absolute bottom-full left-0 z-menu mb-1 w-max max-w-64 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg"
        >
          {errorText[errorCode]}
        </span>
      )}
    </span>
  );
}
