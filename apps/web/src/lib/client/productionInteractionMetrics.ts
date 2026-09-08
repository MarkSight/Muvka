/**
 * I-05 — local lightweight event recording for production workspace interactions.
 *
 * Records user interaction events in memory (no server round-trip) and exposes
 * aggregated session metrics. Designed for analytics-light feedback loops:
 * "how many decisions did the user make this session?" without sending PII or
 * sensitive chat text anywhere.
 *
 * InteractionEvent kinds:
 * - decision: a creative decision was made (approved/revised/cancelled)
 * - click: a button or interactive element was clicked
 * - attachment: an asset/file was attached to a decision or note
 * - page_change: the user navigated to a different production section
 * - active_minute: one wall-clock minute of observed activity
 *
 * Session metrics roll up these events into aggregate counters.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type InteractionKind = "decision" | "click" | "attachment" | "page_change" | "active_minute";

export interface InteractionEvent {
  kind: InteractionKind;
  /** Millisecond epoch timestamp. */
  timestamp: number;
  /** Optional free-text detail — NEVER include sensitive chat text. */
  detail?: string;
}

export interface SessionMetrics {
  totalDecisions: number;
  totalActiveMinutes: number;
  pageChanges: number;
  attachments: number;
  /** Total session duration in milliseconds (wall clock since first event). */
  sessionDurationMs: number;
  /** Number of distinct clicks recorded. */
  totalClicks: number;
}

// ---------------------------------------------------------------------------
// In-memory event store
// ---------------------------------------------------------------------------

const events: InteractionEvent[] = [];
const SESSION_EVENT_LIMIT = 10000;

/**
 * Record an interaction event. Bounded to SESSION_EVENT_LIMIT to prevent
 * unbounded memory growth. Oldest events are dropped when the limit is reached.
 */
export function recordInteraction(event: InteractionEvent): void {
  // Validate
  if (!event.kind || typeof event.timestamp !== "number" || event.timestamp <= 0) {
    console.warn("productionInteractionMetrics: invalid event skipped", event);
    return;
  }

  events.push(event);

  // Bounded store: keep the newest events.
  if (events.length > SESSION_EVENT_LIMIT) {
    const excess = events.length - SESSION_EVENT_LIMIT;
    events.splice(0, excess);
  }
}

/** Convenience shorthand for recording decisions. */
export function recordDecision(detail?: string): void {
  recordInteraction({ kind: "decision", timestamp: Date.now(), detail });
}

/** Convenience shorthand for recording a click. */
export function recordClick(detail?: string): void {
  recordInteraction({ kind: "click", timestamp: Date.now(), detail });
}

/** Convenience shorthand for recording an attachment. */
export function recordAttachment(detail?: string): void {
  recordInteraction({ kind: "attachment", timestamp: Date.now(), detail });
}

/** Convenience shorthand for recording a page change. */
export function recordPageChange(detail?: string): void {
  recordInteraction({ kind: "page_change", timestamp: Date.now(), detail });
}

/** Convenience shorthand for recording an active minute tick. */
export function recordActiveMinute(): void {
  recordInteraction({ kind: "active_minute", timestamp: Date.now() });
}

// ---------------------------------------------------------------------------
// Metrics aggregation
// ---------------------------------------------------------------------------

/** Reset all recorded events (e.g., at session start or end). */
export function resetMetrics(): void {
  events.length = 0;
}

/** Compute session metrics from all recorded events. */
export function getSessionMetrics(): SessionMetrics {
  if (events.length === 0) {
    return {
      totalDecisions: 0,
      totalActiveMinutes: 0,
      pageChanges: 0,
      attachments: 0,
      sessionDurationMs: 0,
      totalClicks: 0,
    };
  }

  const timestamps = events.map((e) => e.timestamp);
  const firstEvent = Math.min(...timestamps);
  const lastEvent = Math.max(...timestamps);

  return {
    totalDecisions: countByKind("decision"),
    totalActiveMinutes: countByKind("active_minute"),
    pageChanges: countByKind("page_change"),
    attachments: countByKind("attachment"),
    sessionDurationMs: lastEvent - firstEvent,
    totalClicks: countByKind("click"),
  };
}

function countByKind(kind: InteractionKind): number {
  return events.filter((e) => e.kind === kind).length;
}

/** Get a copy of all recorded events (for debugging/external reporting). */
export function getRecordedEvents(): readonly InteractionEvent[] {
  return [...events];
}
