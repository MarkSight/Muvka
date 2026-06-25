/**
 * Shared utility: detect whether a tool result represents an error.
 *
 * A tool result is considered an error when it is a non-null object with an
 * own `error` property. This is the canonical check used by both the main
 * agent loop and the isolated-skill sub-loop; centralising it prevents drift.
 */
export function isToolResultError(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.prototype.hasOwnProperty.call(result, "error");
}
