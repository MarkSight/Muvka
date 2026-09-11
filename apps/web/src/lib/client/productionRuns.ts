import type { PlanPatch, RunView } from "@markartland/shared";

/**
 * I-04 — client-side API helpers for production runs.
 *
 * Each function returns a typed result with error handling. URL paths match
 * the API routes at /api/projects/:projectId/production-runs.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RunSummary {
  id: string;
  projectId: string;
  scenario: string;
  planId: string;
  planRevision: number;
  status: string;
  executionMode: string;
  expectedDeliverables: string[];
  revision: number;
  requestId: string;
  blockedReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export type RunViewData = RunView;

export interface PlanSummaryData {
  revision: number;
  scenario: "comic_drama" | "game_promo" | "ad_series";
  workspaceId: string;
  snapshotRefs: string[];
  counts: {
    facts: number;
    anchors: number;
    scenes: number;
    shots: number;
    groups: number;
    deliverables: number;
  };
  deliverables: Array<{
    id: string;
    kind: string;
    episode: number | null;
    variant: string | null;
    required: boolean;
    requiredShotIds: string[];
  }>;
  gaps: Array<{ deliverableId: string; missingShotIds: string[] }>;
}

export interface PlanData {
  projectId: string;
  planId: string;
  revision: number;
  scenario: PlanSummaryData["scenario"];
  summary: PlanSummaryData;
}

export interface RunEventItem {
  seq: number;
  type: string;
  createdAt: number;
}

export interface RunDecisionData {
  decisionId: string;
  runId: string;
  kind: string;
  question: string;
  snapshotHash: string;
  status: "pending" | "resolved";
  answers: Array<{
    resolution: string;
    payload: Record<string, unknown>;
    answeredBy: string;
    answeredAtMs: number;
  }>;
  createdAtMs: number;
}

export interface ClientResult<T> {
  ok: true;
  value: T;
  reused?: boolean;
}

export interface ClientError {
  ok: false;
  error: string;
  message?: string;
  retryable?: boolean;
  status: number;
}

export type ClientResponse<T> = ClientResult<T> | ClientError;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class ProductionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly retryable: boolean,
  ) {
    super(`production API error (${status}): ${code} — ${message}`);
    this.name = "ProductionApiError";
  }
}

async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<ClientResponse<T>> {
  try {
    const response = await fetch(url, {
      headers: {
        "content-type": "application/json",
        ...options.headers,
      },
      ...options,
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
      return {
        ok: false,
        error: body.error ?? "unknown_error",
        message: body.message ?? response.statusText,
        retryable: body.retryable ?? false,
        status: response.status,
      };
    }

    return {
      ok: true,
      value: body as T,
      reused: body.reused,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: "network_error",
      message,
      retryable: true,
      status: 0,
    };
  }
}

function apiUrl(projectId: string, ...segments: string[]): string {
  const base = `/api/projects/${encodeURIComponent(projectId)}/production-runs`;
  return segments.length > 0 ? `${base}/${segments.join("/")}` : base;
}

// ---------------------------------------------------------------------------
// API functions
// ---------------------------------------------------------------------------

/** Fetch a list of runs for a project. */
export async function fetchRuns(
  projectId: string,
  options?: { limit?: number; offset?: number },
): Promise<ClientResponse<{ runs: RunSummary[] }>> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.offset !== undefined) params.set("offset", String(options.offset));
  const qs = params.toString();
  const url = apiUrl(projectId) + (qs ? `?${qs}` : "");
  return apiFetch<{ runs: RunSummary[] }>(url);
}

/** Fetch the current persisted plan summary without causing any writes. */
export async function fetchPlanSummary(
  projectId: string,
  planId?: string,
): Promise<
  ClientResponse<{
    projectId: string;
    planId: string;
    revision: number;
    scenario: PlanData["scenario"];
    summary: PlanSummaryData;
  }>
> {
  const query = planId ? `?planId=${encodeURIComponent(planId)}` : "";
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans${query}`);
}

/** Fetch a single run view by ID. */
export async function fetchRun(
  projectId: string,
  runId: string,
): Promise<ClientResponse<{ view: RunViewData; events: RunEventItem[] }>> {
  const url = apiUrl(projectId, runId);
  return apiFetch<{ view: RunViewData; events: RunEventItem[] }>(url);
}

/** Create a new production run. */
export async function createRun(
  projectId: string,
  input: {
    planId: string;
    requestId: string;
    expectedRevision: number;
    deliverableIds: string[];
    executionMode?: "auto" | "preview" | "interactive";
  },
): Promise<ClientResponse<{ run: RunSummary; reused: boolean }>> {
  const url = apiUrl(projectId);
  return apiFetch<{ run: RunSummary; reused: boolean }>(url, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Submit an action (pause, resume, cancel) to a run. */
export async function submitAction(
  projectId: string,
  runId: string,
  action: "pause" | "resume" | "cancel",
  reason?: string,
  expectedRevision?: number,
): Promise<
  ClientResponse<{ run: { id: string; status: string; revision: number; updatedAtMs: number } }>
> {
  const url = apiUrl(projectId, runId, "actions");
  return apiFetch(url, {
    method: "POST",
    body: JSON.stringify({
      action,
      reason,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    }),
  });
}

/** Preview a structured D-owned plan patch; this endpoint never mutates. */
export async function previewPlanPatch(
  projectId: string,
  patch: PlanPatch,
): Promise<ClientResponse<{ preview: Record<string, unknown> }>> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans/patch`, {
    method: "POST",
    body: JSON.stringify({ mode: "preview", patch }),
  });
}

/** Commit a reviewed structured plan patch with the server-side CAS. */
export async function commitPlanPatch(
  projectId: string,
  patch: PlanPatch,
  requestId: string,
): Promise<
  ClientResponse<{
    planId: string;
    revision: number;
    reused: boolean;
    summary: PlanSummaryData | null;
  }>
> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans/patch`, {
    method: "POST",
    body: JSON.stringify({ mode: "commit", patch, requestId }),
  });
}

/** Fetch pending decisions for a run. */
export async function fetchDecisions(
  projectId: string,
  runId: string,
): Promise<ClientResponse<{ decisions: RunDecisionData[] }>> {
  const url = apiUrl(projectId, runId, "decisions");
  return apiFetch<{ decisions: RunDecisionData[] }>(url);
}

/** Resolve a pending decision. */
export async function resolveDecision(
  projectId: string,
  runId: string,
  input: {
    decisionId: string;
    resolution: "approved" | "revised" | "cancelled";
    answeredBy: string;
    displayedSnapshotHash: string;
    payload?: Record<string, unknown>;
  },
): Promise<ClientResponse<{ decision: RunDecisionData; reused: boolean }>> {
  const url = apiUrl(projectId, runId, "decisions");
  return apiFetch<{ decision: RunDecisionData; reused: boolean }>(url, {
    method: "POST",
    body: JSON.stringify({
      decisionId: input.decisionId,
      resolution: input.resolution,
      answeredBy: input.answeredBy,
      displayedSnapshotHash: input.displayedSnapshotHash,
      payload: input.payload ?? {},
    }),
  });
}

/** Fetch run and decisions in parallel (common pattern for the workspace). */
export async function fetchRunWithDecisions(
  projectId: string,
  runId: string,
): Promise<
  ClientResponse<{
    view: RunViewData;
    events: RunEventItem[];
    decisions: RunDecisionData[];
  }>
> {
  const [runResult, decisionsResult] = await Promise.all([
    fetchRun(projectId, runId),
    fetchDecisions(projectId, runId),
  ]);

  if (!runResult.ok) return runResult;
  if (!decisionsResult.ok) return decisionsResult;

  return {
    ok: true,
    value: {
      view: runResult.value.view,
      events: runResult.value.events,
      decisions: decisionsResult.value.decisions,
    },
  };
}

/** Check if a client error is a transient failure that can be retried. */
export function isRetryable(error: ClientError): boolean {
  return (
    error.retryable === true || error.status === 0 || error.status === 409 || error.status === 503
  );
}

/** Reconnection helper: wait before retrying. */
export function retryDelay(attempt: number, baseMs = 1000, maxMs = 30000): number {
  const delay = Math.min(baseMs * 2 ** attempt, maxMs);
  // Add jitter: +/- 20%
  const jitter = delay * 0.2 * (Math.random() * 2 - 1);
  // Jitter is applied after the exponential cap, so clamp again. Otherwise
  // a capped delay can exceed maxMs by up to 20% and make reconnect timing
  // violate the caller's upper bound.
  return Math.min(maxMs, Math.max(0, Math.round(delay + jitter)));
}

/** Retry an async function with exponential backoff. */
export async function withRetry<T>(
  fn: () => Promise<ClientResponse<T>>,
  options?: { maxAttempts?: number; onRetry?: (error: ClientError, attempt: number) => void },
): Promise<ClientResponse<T>> {
  const maxAttempts = options?.maxAttempts ?? 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const result = await fn();
    if (result.ok) return result;
    if (!isRetryable(result)) return result;
    if (attempt < maxAttempts - 1) {
      options?.onRetry?.(result, attempt);
      await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
    }
  }
  // Last attempt
  return fn();
}
