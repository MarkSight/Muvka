/**
 * Creation workspace model (首页会话式生成与项目选择 D-001/D-002/D-011, T-E06-F02-032).
 *
 * Pure logic only — view resolution, the empty-state geometry clamp and the
 * timeline pagination parameters live here so `CreationWorkspace` stays a
 * props-driven view (D-012) and `CreationHomeShell` stays the single state
 * owner. No React imports, no fetching, no persistence.
 */

/** Props-driven restore phase for a previously submitted session (D-002 #7). */
export type CreationRestorePhase = "loading" | "ready" | "failed";

export type CreationWorkspaceView = "restore-loading" | "restore-failed" | "empty" | "timeline";

/**
 * D-001/D-011: no active thread renders the empty generator state; an active
 * thread renders the request timeline. Restore states win while the shell is
 * still rehydrating or failed to rehydrate — the view must never flash the
 * empty state over a session that may still exist.
 */
export function resolveWorkspaceView(
  phase: CreationRestorePhase,
  activeThreadId: string | null,
): CreationWorkspaceView {
  if (phase === "loading") return "restore-loading";
  if (phase === "failed") return "restore-failed";
  return activeThreadId ? "timeline" : "empty";
}

/**
 * D-011: the empty-state input card's center line must sit between 30% and
 * 38% of the available height. 34% is the documented midpoint the CSS token
 * targets; the clamp keeps parent-supplied overrides inside the band.
 */
export const EMPTY_STATE_CENTER_LINE_MIN = 0.3;
export const EMPTY_STATE_CENTER_LINE_MAX = 0.38;
export const EMPTY_STATE_CENTER_LINE_DEFAULT = 0.34;
/** D-011: the empty-state input card never renders shorter than 176px. */
export const EMPTY_STATE_CARD_MIN_HEIGHT_PX = 176;

export function clampEmptyStateCenterLine(ratio: number): number {
  if (Number.isNaN(ratio)) return EMPTY_STATE_CENTER_LINE_DEFAULT;
  return Math.min(EMPTY_STATE_CENTER_LINE_MAX, Math.max(EMPTY_STATE_CENTER_LINE_MIN, ratio));
}

/**
 * D-002/D-011: an active session's timeline pages requests 500 at a time with
 * an after-cursor. The limit is clamped to 1..500 so a caller cannot request
 * an unbounded page, and a whitespace-only cursor degrades to "first page".
 */
export const TIMELINE_PAGE_SIZE = 500;

export function timelinePaginationParams(options: {
  cursor?: string | null;
  limit?: number;
}): { limit: number; cursor: string | null } {
  const requested = Math.floor(options.limit ?? TIMELINE_PAGE_SIZE);
  const limit = Math.min(
    Math.max(Number.isFinite(requested) ? requested : 1, 1),
    TIMELINE_PAGE_SIZE,
  );
  const cursor = options.cursor?.trim();
  return cursor ? { limit, cursor } : { limit, cursor: null };
}
