/**
 * Creation timeline model (首页会话式生成与项目选择 D-006/D-025/C-003,
 * T-E06-F07-037).
 *
 * Pure aggregation only. Message-flow rows are a projection, not the recovery
 * truth (D-025): flat request rows + flat output rows are grouped into one
 * view model per request, newest first, with the partial-failure grouping
 * (D-006: 局部失败保留成功候选) and the capability-gated next-step actions.
 * `CreationTimeline` stays a props-driven renderer and the Shell stays the
 * single fetch owner (D-012).
 */

/** Fields the component needs from a `generation_requests` summary row. */
export interface TimelineRequestRow {
  id: string;
  state: string;
  createdAt: number;
  modality: string;
  promptText: string;
  /** D-006 lineage: set when this request derived from an earlier one. */
  parentRequestId?: string | null;
  /** D-006 lineage operation: variant / extend / regenerate / … */
  operation?: string | null;
  /**
   * The recipe's frozen requested aspect (2026-09-25); null for "adaptive"
   * video or a legacy row. Optional so every existing test fixture that
   * builds a bare row still type-checks.
   */
  aspect?: string | null;
}

/** Fields the component needs from a `generation_request_outputs` row. */
export interface TimelineOutputRow {
  id: string;
  requestId: string;
  ordinal: number;
  state: string;
  hasNativeAudio?: boolean;
  lateResult?: boolean;
  mediaVersionId?: string | null;
  errorReason?: string | null;
  /** Optional technical metadata joined from the media version, for the card. */
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  mediaKind?: string | null;
}

/** A request row that already carries its grouped outputs (parent-assembled). */
export interface TimelineRequestWithOutputs extends TimelineRequestRow {
  outputs: readonly TimelineOutputRow[];
}

/** Candidate state machine values we render distinctly (D-025). */
export type TimelineCandidateState =
  | "placeholder"
  | "materializing"
  | "ready"
  | "failed"
  | "quarantined"
  | "deleted";

/** Next-step action kinds (D-002 #7), each with its capability gate. */
export type TimelineActionKind =
  | "download"
  | "use_reference"
  | "variant"
  | "extend"
  | "regenerate"
  | "archive"
  | "delete";

export interface TimelineAction {
  kind: TimelineActionKind;
  enabled: boolean;
  /** i18n key explaining why the action is unavailable (D-013 可解释). */
  disabledReasonKey: string | null;
}

export interface TimelineOutputView {
  id: string;
  requestId: string;
  ordinal: number;
  state: TimelineCandidateState | (string & {});
  hasNativeAudio: boolean;
  lateResult: boolean;
  mediaVersionId: string | null;
  errorReason: string | null;
  actions: TimelineAction[];
  width: number | null;
  height: number | null;
  durationMs: number | null;
  mediaKind: string | null;
}

export interface TimelineRequestView {
  id: string;
  state: string;
  createdAt: number;
  modality: string;
  promptText: string;
  parentRequestId: string | null;
  operation: string | null;
  /** The recipe's frozen requested aspect (2026-09-25); null for "adaptive" video or a legacy row. */
  aspect: string | null;
  outputs: TimelineOutputView[];
  /** D-006 partial failure: the succeeded and failed groups side by side. */
  succeeded: TimelineOutputView[];
  failed: TimelineOutputView[];
  isPartial: boolean;
}

/** C-003: the timeline first fetches the latest 40 requests, then cursors. */
export const TIMELINE_REQUESTS_PAGE_SIZE = 40;

function isFailedState(state: string): boolean {
  return state === "failed" || state === "quarantined" || state === "deleted";
}

/**
 * Capability gates for one output's next-step actions (D-002 #7 / D-013):
 * failed candidates expose no actions and explain why (不对失败动作假装可用);
 * download needs a stored media version; the recipe-building actions only
 * apply to ready candidates.
 */
export function nextActionsForOutput(output: TimelineOutputRow): TimelineAction[] {
  const failed = isFailedState(output.state);
  const ready = output.state === "ready";
  const hasVersion = typeof output.mediaVersionId === "string" && output.mediaVersionId !== "";
  const failReason = "creationTimelineFailedNoActions";
  const needsVersion = "creationTimelineDownloadUnavailable";
  const needsReady = "creationTimelineNotReady";
  // 2026-09-25: delete is available for anything with a settled outcome
  // (ready, failed, quarantined) — only an in-flight candidate (nothing to
  // delete yet) or an already-deleted one gate it off, unlike every other
  // action above which a failed/quarantined candidate loses entirely.
  const inProgress = output.state === "placeholder" || output.state === "materializing";
  const alreadyDeleted = output.state === "deleted";
  // download/archive need a stored version; the recipe-building actions need a
  // ready candidate; a failed candidate offers nothing and explains why.
  const versionActionReason = failed ? failReason : hasVersion ? null : needsVersion;
  const readyActionReason = failed ? failReason : !ready ? needsReady : null;
  const useReferenceReason = failed
    ? failReason
    : !ready
      ? needsReady
      : !hasVersion
        ? needsVersion
        : null;
  return [
    { kind: "download", enabled: !failed && hasVersion, disabledReasonKey: versionActionReason },
    {
      kind: "use_reference",
      enabled: !failed && ready && hasVersion,
      disabledReasonKey: useReferenceReason,
    },
    { kind: "variant", enabled: !failed && ready, disabledReasonKey: readyActionReason },
    { kind: "extend", enabled: !failed && ready, disabledReasonKey: readyActionReason },
    // 2026-09-24: a failed candidate is retried by re-running its frozen
    // recipe (the same regenerate lineage); the card labels it "重试".
    {
      kind: "regenerate",
      enabled: failed ? output.state === "failed" : ready,
      disabledReasonKey: failed
        ? output.state === "failed"
          ? null
          : failReason
        : readyActionReason,
    },
    { kind: "archive", enabled: !failed && hasVersion, disabledReasonKey: versionActionReason },
    {
      kind: "delete",
      enabled: !inProgress && !alreadyDeleted,
      disabledReasonKey: alreadyDeleted
        ? "creationTimelineAlreadyDeleted"
        : inProgress
          ? needsReady
          : null,
    },
  ];
}

function toOutputView(output: TimelineOutputRow): TimelineOutputView {
  return {
    id: output.id,
    requestId: output.requestId,
    ordinal: output.ordinal,
    state: output.state,
    hasNativeAudio: output.hasNativeAudio === true,
    lateResult: output.lateResult === true,
    mediaVersionId: output.mediaVersionId ?? null,
    errorReason: output.errorReason ?? null,
    actions: nextActionsForOutput(output),
    width: output.width ?? null,
    height: output.height ?? null,
    durationMs: output.durationMs ?? null,
    mediaKind: output.mediaKind ?? null,
  };
}

function byOrdinal(a: TimelineOutputRow, b: TimelineOutputRow): number {
  if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Builds one request's view model; outputs arrive sorted and deduped. */
export function timelineRequestView(
  request: TimelineRequestRow,
  outputs: readonly TimelineOutputRow[],
): TimelineRequestView {
  const seen = new Set<string>();
  const unique = outputs.filter((output) => {
    if (seen.has(output.id)) return false;
    seen.add(output.id);
    return true;
  });
  const views = [...unique].sort(byOrdinal).map(toOutputView);
  const succeeded = views.filter((view) => !isFailedState(view.state));
  const failed = views.filter((view) => isFailedState(view.state));
  return {
    id: request.id,
    state: request.state,
    createdAt: request.createdAt,
    modality: request.modality,
    promptText: request.promptText,
    parentRequestId: request.parentRequestId ?? null,
    operation: request.operation ?? null,
    aspect: request.aspect ?? null,
    outputs: views,
    succeeded,
    failed,
    // D-006 partial: explicit state, or a mix of successes and failures.
    isPartial:
      request.state === "partially_succeeded" || (succeeded.length > 0 && failed.length > 0),
  };
}

/** D-011/C-003 display order: newest request first, `id` as the tiebreak. */
export function sortTimelineRequests<T extends TimelineRequestRow>(requests: readonly T[]): T[] {
  return [...requests].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

/**
 * The aggregation entry point for parents assembling from flat rows
 * (T-E06-F07-037): request rows + output rows → newest-first view models.
 */
export function aggregateTimeline(
  requests: readonly TimelineRequestRow[],
  outputs: readonly TimelineOutputRow[],
): TimelineRequestView[] {
  const byRequest = new Map<string, TimelineOutputRow[]>();
  for (const output of outputs) {
    const bucket = byRequest.get(output.requestId);
    if (bucket) bucket.push(output);
    else byRequest.set(output.requestId, [output]);
  }
  return sortTimelineRequests(requests).map((request) =>
    timelineRequestView(request, byRequest.get(request.id) ?? []),
  );
}

/**
 * Same pipeline for parents that already hold the nested
 * `props.requests` shape (requests with their outputs attached).
 */
export function timelineRequestViewModels(
  requests: readonly TimelineRequestWithOutputs[],
): TimelineRequestView[] {
  return sortTimelineRequests(requests).map((request) =>
    timelineRequestView(request, request.outputs),
  );
}

/**
 * Concatenates one cursor page into the accumulated list, dropping ids that
 * are already present (stale/racing page responses never duplicate a card).
 */
export function appendTimelinePage<T extends TimelineRequestRow>(
  current: readonly T[],
  page: readonly T[],
): T[] {
  const seen = new Set(current.map((item) => item.id));
  const merged: T[] = [...current];
  for (const item of page) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/** Builds the `GET /api/creation/threads/[id]?requests=1` URL (C-003). */
export function timelineRequestsUrl(
  threadId: string,
  options: { cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  params.set("requests", "1");
  params.set("limit", String(options.limit ?? TIMELINE_REQUESTS_PAGE_SIZE));
  if (options.cursor) params.set("cursor", options.cursor);
  return `/api/creation/threads/${encodeURIComponent(threadId)}?${params.toString()}`;
}

/**
 * Maps a request state to its i18n key; unknown states fall back to the raw
 * value at the call site so a new server state degrades visibly, not blank.
 */
export function timelineStateKey(state: string): string {
  switch (state) {
    case "draft":
      return "creationTimelineStateDraft";
    case "accepted":
      return "creationTimelineStateAccepted";
    case "queued":
      return "creationTimelineStateQueued";
    case "running":
      return "creationTimelineStateRunning";
    case "partially_succeeded":
      return "creationTimelineStatePartial";
    case "succeeded":
      return "creationTimelineStateSucceeded";
    case "failed":
      return "creationTimelineStateFailed";
    case "cancelled":
      return "creationTimelineStateCancelled";
    default:
      return state;
  }
}

/** Request states that still have work in flight (no live-push yet — the
 * shell polls the timeline at a fast interval while any of these are open). */
const ACTIVE_REQUEST_STATES = new Set(["accepted", "queued", "running"]);

export function hasActiveTimelineRequest(
  rows: readonly Pick<TimelineRequestRow, "state">[],
): boolean {
  return rows.some((row) => ACTIVE_REQUEST_STATES.has(row.state));
}

/** Maps a candidate state to its i18n key (same unknown-state fallback). */
export function timelineCandidateStateKey(state: string): string {
  switch (state) {
    case "placeholder":
      return "creationTimelineCandidatePlaceholder";
    case "materializing":
      return "creationTimelineCandidateMaterializing";
    case "ready":
      return "creationTimelineCandidateReady";
    case "failed":
      return "creationTimelineCandidateFailed";
    case "quarantined":
      return "creationTimelineCandidateQuarantined";
    case "deleted":
      return "creationTimelineCandidateDeleted";
    default:
      return state;
  }
}
