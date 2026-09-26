/**
 * 把 Agent 聊天失败时拿到的各种值归一成可展示的 `Error`。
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
