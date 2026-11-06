/**
 * 语音输入的客户端 owner（D-813）：录音状态机、可用性判定与 `useDictation`。
 *
 * 只用标准录音接口（`getUserMedia` + `MediaRecorder`），不引用浏览器内置语音识别接口：识别统一交给
 * 服务端同一个识别 Provider（`POST /api/me/speech/dictations`），录音容器取浏览器第一个支持的值，
 * 服务端按文件头判定、不信客户端声明类型。
 *
 * 生命周期：点击开始 → 申请麦克风 → 录音 → 再次点击停止并上传；Esc / 组件卸载 → 取消并丢弃；
 * 到 `DICTATION_MAX_MS` 自动停止并上传；短于 `DICTATION_MIN_MS` 丢弃。任何结束路径都立即 `track.stop()`
 * 释放麦克风，识别文本只交给调用方插入，从不自动提交。
 */
"use client";

import {
  DICTATION_MAX_MS,
  DICTATION_MIN_MS,
  type DictationResponse,
} from "@/app/api/me/speech/dictations/contract";
import { useCallback, useEffect, useReducer, useRef } from "react";

export { DICTATION_MAX_MS, DICTATION_MIN_MS };

export type DictationUnavailableReason =
  | "insecure_context"
  | "unsupported"
  | "no_model"
  | "policy_blocked";

/** 面向用户的错误码，与字典键 `dictation<Code>` 一一对应（见 `DictationButton`）。 */
export type DictationErrorCode =
  | "mic_denied"
  | "mic_not_found"
  | "mic_busy"
  | "too_short"
  | "too_long"
  | "empty"
  | "no_audio"
  | "failed";

export type DictationState =
  | { kind: "idle" }
  | { kind: "unavailable"; reason: DictationUnavailableReason }
  | { kind: "requesting_permission" }
  | { kind: "recording"; startedAt: number }
  | { kind: "transcribing" }
  | { kind: "error"; code: DictationErrorCode };

export type DictationEvent =
  | { type: "availability"; result: ReturnType<typeof dictationAvailability> }
  | { type: "request_permission" }
  | { type: "recording_started"; startedAt: number }
  | { type: "stop" }
  | { type: "transcribed" }
  | { type: "fail"; code: DictationErrorCode }
  | { type: "block"; reason: DictationUnavailableReason }
  | { type: "cancel" }
  | { type: "dismiss_error" };

export interface DictationEnv {
  isSecureContext: boolean;
  hasMediaDevices: boolean;
  hasRecorder: boolean;
  transcriptionAvailable: boolean;
}

/**
 * 环境可用性。优先级：非安全上下文（此时 `navigator.mediaDevices` 不存在，先说清根因）→ 缺录音接口 →
 * 没有识别模型。
 */
export function dictationAvailability(
  env: DictationEnv,
): { ok: true } | { ok: false; reason: DictationUnavailableReason } {
  if (!env.isSecureContext) return { ok: false, reason: "insecure_context" };
  if (!env.hasMediaDevices || !env.hasRecorder) return { ok: false, reason: "unsupported" };
  if (!env.transcriptionAvailable) return { ok: false, reason: "no_model" };
  return { ok: true };
}

export function dictationReducer(state: DictationState, event: DictationEvent): DictationState {
  switch (event.type) {
    case "availability":
      if (!event.result.ok) {
        // 录音 / 上传进行中不被可用性刷新打断，结束后下一次刷新再生效。
        return state.kind === "idle" || state.kind === "unavailable" || state.kind === "error"
          ? { kind: "unavailable", reason: event.result.reason }
          : state;
      }
      return state.kind === "unavailable" ? { kind: "idle" } : state;
    case "request_permission":
      return state.kind === "idle" || state.kind === "error"
        ? { kind: "requesting_permission" }
        : state;
    case "recording_started":
      return state.kind === "requesting_permission"
        ? { kind: "recording", startedAt: event.startedAt }
        : state;
    case "stop":
      return state.kind === "recording" ? { kind: "transcribing" } : state;
    case "transcribed":
    case "dismiss_error":
    case "cancel":
      return state.kind === "unavailable" ? state : { kind: "idle" };
    case "fail":
      return state.kind === "unavailable" ? state : { kind: "error", code: event.code };
    case "block":
      return { kind: "unavailable", reason: event.reason };
  }
}

/** 录音容器候选，按偏好排序；取浏览器第一个支持的值。 */
const RECORDER_MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];

export function pickRecorderMime(): string | null {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return null;
  }
  return RECORDER_MIME_CANDIDATES.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? null;
}

/** 在光标处插入文本（选区则替换），返回新值与插入后的光标位置。 */
export function insertTextAtCursor(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  text: string,
): { value: string; caret: number } {
  const start = Math.min(selectionStart, selectionEnd);
  const end = Math.max(selectionStart, selectionEnd);
  return { value: value.slice(0, start) + text + value.slice(end), caret: start + text.length };
}

/** 麦克风申请失败的异常名 → 用户可行动的错误。 */
function classifyMediaError(error: unknown): DictationEvent {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") return { type: "fail", code: "mic_denied" };
  if (name === "NotFoundError") return { type: "fail", code: "mic_not_found" };
  if (name === "NotReadableError") return { type: "fail", code: "mic_busy" };
  if (name === "SecurityError") return { type: "block", reason: "policy_blocked" };
  return { type: "fail", code: "failed" };
}

/** 服务端稳定错误码 → 用户可见事件；其余码一律「识别失败」。 */
function classifyServerError(code: string | undefined): DictationEvent {
  switch (code) {
    case "transcription_provider_missing":
      return { type: "block", reason: "no_model" };
    case "dictation_too_short":
      return { type: "fail", code: "too_short" };
    case "dictation_too_long":
    case "payload_too_large":
      return { type: "fail", code: "too_long" };
    case "dictation_no_audio":
      return { type: "fail", code: "no_audio" };
    default:
      return { type: "fail", code: "failed" };
  }
}

function readEnv(transcriptionAvailable: boolean): DictationEnv {
  return {
    isSecureContext: typeof window !== "undefined" && window.isSecureContext,
    hasMediaDevices:
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
    hasRecorder: pickRecorderMime() !== null,
    transcriptionAvailable,
  };
}

export interface UseDictationInput {
  projectId?: string;
  /** 界面语言提示；服务端仅在模型声明支持该语言时才转发。 */
  language?: string;
  onText: (text: string) => void;
}

export function useDictation(input: UseDictationInput): {
  state: DictationState;
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
  dismissError(): void;
} {
  const [state, dispatch] = useReducer(dictationReducer, { kind: "idle" } as DictationState);
  const latest = useRef(input);
  latest.current = input;
  const stateRef = useRef(state);
  stateRef.current = state;

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const uploadRef = useRef<AbortController | null>(null);
  /** 取消标记：`onstop` 里据此丢弃数据而不是上传。 */
  const discardRef = useRef(false);

  const releaseStream = useCallback(() => {
    if (maxTimerRef.current) clearTimeout(maxTimerRef.current);
    maxTimerRef.current = null;
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
  }, []);

  // 挂载时判定环境，并读一次识别模型状态；服务端渲染阶段不碰浏览器接口，避免水合不一致。
  useEffect(() => {
    dispatch({ type: "availability", result: dictationAvailability(readEnv(true)) });
    const controller = new AbortController();
    fetch("/api/me/speech/status", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { transcription?: { available?: boolean } } | null) => {
        if (!body) return;
        dispatch({
          type: "availability",
          result: dictationAvailability(readEnv(body.transcription?.available === true)),
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const upload = useCallback(async (blob: Blob) => {
    const controller = new AbortController();
    uploadRef.current = controller;
    try {
      const form = new FormData();
      form.append("audio", blob, "dictation");
      if (latest.current.projectId) form.append("projectId", latest.current.projectId);
      if (latest.current.language) form.append("language", latest.current.language);
      const response = await fetch("/api/me/speech/dictations", {
        method: "POST",
        body: form,
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        dispatch(classifyServerError(body?.error));
        return;
      }
      const result = (await response.json()) as DictationResponse;
      const text = result.text.trim();
      if (!text) {
        dispatch({ type: "fail", code: "empty" });
        return;
      }
      latest.current.onText(text);
      dispatch({ type: "transcribed" });
    } catch {
      // 主动取消（卸载 / Esc）不是错误；其余网络失败给通用提示。
      if (!controller.signal.aborted) dispatch({ type: "fail", code: "failed" });
    } finally {
      if (uploadRef.current === controller) uploadRef.current = null;
    }
  }, []);

  const start = useCallback(async () => {
    const current = stateRef.current;
    if (current.kind !== "idle" && current.kind !== "error") return;
    const mime = pickRecorderMime();
    if (!mime) {
      dispatch({ type: "availability", result: dictationAvailability(readEnv(true)) });
      return;
    }
    dispatch({ type: "request_permission" });
    discardRef.current = false;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      dispatch(classifyMediaError(error));
      return;
    }
    // 等待授权期间用户可能已取消（Esc / 卸载）：此时直接释放，不开始录音。
    if (discardRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    streamRef.current = stream;
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    recorderRef.current = recorder;
    const startedAt = Date.now();
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.onstop = () => {
      releaseStream();
      recorderRef.current = null;
      if (discardRef.current) return;
      if (Date.now() - startedAt < DICTATION_MIN_MS) {
        dispatch({ type: "fail", code: "too_short" });
        return;
      }
      void upload(new Blob(chunks, { type: recorder.mimeType || mime }));
    };
    recorder.start();
    maxTimerRef.current = setTimeout(() => {
      if (recorder.state === "recording") {
        dispatch({ type: "stop" });
        recorder.stop();
      }
    }, DICTATION_MAX_MS);
    dispatch({ type: "recording_started", startedAt });
  }, [releaseStream, upload]);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    dispatch({ type: "stop" });
    recorder.stop();
  }, []);

  const cancel = useCallback(() => {
    discardRef.current = true;
    uploadRef.current?.abort();
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      // 摘掉 onstop：停止事件是异步派发的，不摘会在随后的新一轮录音期间误触发上传。
      recorder.onstop = null;
      recorder.stop();
    }
    releaseStream();
    recorderRef.current = null;
    dispatch({ type: "cancel" });
  }, [releaseStream]);

  const dismissError = useCallback(() => dispatch({ type: "dismiss_error" }), []);

  // 卸载（含离开页面）即取消并丢弃。
  useEffect(() => {
    return () => {
      discardRef.current = true;
      uploadRef.current?.abort();
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
      releaseStream();
    };
  }, [releaseStream]);

  return { state, start, stop, cancel, dismissError };
}
