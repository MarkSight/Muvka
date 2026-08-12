export type ByteRange = { start: number; end: number };

/** Only shared generated media and the current project's uploads are previewable. */
export function isProjectMediaRef(dataRef: string, projectId: string): boolean {
  return dataRef.startsWith("storage/") || dataRef.startsWith(`projects/${projectId}/uploads/`);
}

/**
 * Parse one byte range. `null` means no Range header; `invalid` means the
 * caller must return 416 rather than silently serving the full file.
 */
export function parseSingleByteRangeHeader(
  value: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";

  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  ) {
    return "invalid";
  }

  if (first === null) {
    if (last === null || last <= 0) return "invalid";
    return { start: Math.max(size - last, 0), end: size - 1 };
  }
  if (first >= size) return "invalid";
  const end = last === null ? size - 1 : Math.min(last, size - 1);
  return first <= end ? { start: first, end } : "invalid";
}
