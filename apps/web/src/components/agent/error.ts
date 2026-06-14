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
