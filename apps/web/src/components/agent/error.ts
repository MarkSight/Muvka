import { knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import type { Dict } from "@/lib/i18n/dictionaries";

/**
 * 把 Agent 聊天失败时拿到的各种值归一成内部使用的 `Error`。
 *
 * 入参来自 `useChat` 的 `onError`，实际见过三种：`Error`、浏览器 `Event`（附件读取失败时
 * `FileReader` 抛的是事件，直接展示会变成 `[object Event]`）、以及非空字符串。
 * 末位兜底返回固定文案的 `Error`，因此调用方不必再判空。
 */
export function coerceChatError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (isBrowserEvent(value)) {
    const readerError = fileReaderErrorMessage(value);
    if (readerError) return new Error(`Chat request failed: ${readerError}`);
    return new Error(`Chat request failed while handling a browser "${value.type}" event.`);
  }
  if (typeof value === "string" && value.trim()) return new Error(value);
  return new Error("Chat request failed.");
}

function isBrowserEvent(value: unknown): value is Event {
  return typeof Event !== "undefined" && value instanceof Event;
}

function fileReaderErrorMessage(event: Event): string | null {
  const target = event.target as { error?: { message?: string; name?: string } | null } | null;
  return target?.error?.message ?? target?.error?.name ?? null;
}

const RECALL_FAILED_ERROR_PREFIX = "agent_recall_failed:";

/** 原始异常可能包含协议载荷和项目内容；只展示完整稳定码对应的文案，其余使用本地化摘要。 */
export function chatErrorMessage(value: unknown, t: Dict): string {
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  if (message.startsWith(RECALL_FAILED_ERROR_PREFIX)) {
    const code = message.slice(RECALL_FAILED_ERROR_PREFIX.length);
    return /^[a-z][a-z0-9_]*$/.test(code)
      ? t.agentRecallFailedError.replace("{code}", code)
      : t.agentResponseFailed;
  }
  if (!/^[a-z][a-z0-9_]*$/.test(message)) return t.agentResponseFailed;
  if (message === "network_unreachable") return t.errNetwork;
  return knownDiagnosticCodeText(message, t) ?? t.agentResponseFailed;
}
