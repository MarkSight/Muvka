import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ClientResponse,
  createRun,
  fetchDecisions,
  fetchRun,
  fetchRunWithDecisions,
  fetchRuns,
  isRetryable,
  resolveDecision,
  retryDelay,
  submitAction,
  withRetry,
} from "./productionRuns";

/**
 * I-04 — client-side API helper tests.
 *
 * Tests each function with mocked fetch, error mapping, and reconnection/recovery
 * patterns.
 */

// ---------------------------------------------------------------------------
// Mock fetch
// ---------------------------------------------------------------------------

function mockFetch(response: {
  ok?: boolean;
  status?: number;
  body?: unknown;
  error?: string;
  message?: string;
  retryable?: boolean;
}) {
  const status = response.status ?? (response.ok !== false ? 200 : 400);
  const body =
    response.ok !== false
      ? (response.body ?? {})
      : {
          error: response.error ?? "test_error",
          message: response.message ?? "test error",
          retryable: response.retryable ?? false,
        };

  return vi.mocked(fetch).mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function mockNetworkError() {
  return vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    ),
  );
});

// ---------------------------------------------------------------------------
// fetchRuns
// ---------------------------------------------------------------------------

describe("fetchRuns", () => {
  it("returns run list on success", async () => {
    mockFetch({
      ok: true,
      body: {
        runs: [
          {
            id: "run_1",
            projectId: "prj_1",
            scenario: "ad_series",
            status: "running",
            planId: "plan_1",
            planRevision: 1,
            revision: 0,
            createdAtMs: 1000,
            updatedAtMs: 1000,
          },
        ],
      },
    });

    const result = await fetchRuns("prj_1");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    const fetchRunsValue = result.value;
    expect(fetchRunsValue.runs).toHaveLength(1);
    expect(fetchRunsValue.runs[0]!.id).toBe("run_1");
  });

  it("error maps to ClientError", async () => {
    mockFetch({
      ok: false,
      status: 404,
      error: "not_found",
      message: "project not found",
    });

    const result = await fetchRuns("prj_1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("not_found");
    expect(result.status).toBe(404);
  });

  it("network error maps to network_error", async () => {
    mockNetworkError();

    const result = await fetchRuns("prj_1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("network_error");
    expect(result.retryable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// fetchRun
// ---------------------------------------------------------------------------

describe("fetchRun", () => {
  it("returns run view on success", async () => {
    mockFetch({
      ok: true,
      body: {
        view: {
          runId: "run_1",
          projectId: "prj_1",
          scenario: "ad_series",
          status: "running",
          revision: 0,
          planRef: { planId: "plan_1", revision: 1 },
          executionMode: "auto",
          expectedDeliverables: ["del_1"],
          completedDeliverables: [],
          missingDeliverables: [],
          pendingDecisions: [],
          budgetView: {
            currency: "CNY",
            reservedMinor: 0,
            actualMinor: 0,
            releasedMinor: 0,
            hasUnknownAmount: false,
            authorizationMinor: null,
          },
          blockedReason: null,
          eventsCursor: 0,
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
        events: [],
      },
    });

    const result = await fetchRun("prj_1", "run_1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.view.runId).toBe("run_1");
    expect(result.value.events).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// createRun
// ---------------------------------------------------------------------------

describe("createRun", () => {
  it("creates run and returns result", async () => {
    mockFetch({
      ok: true,
      status: 201,
      body: {
        run: {
          id: "run_new",
          projectId: "prj_1",
          status: "running",
          planId: "plan_1",
          planRevision: 1,
          revision: 0,
          createdAtMs: 2000,
          updatedAtMs: 2000,
        },
        reused: false,
      },
    });

    const result = await createRun("prj_1", {
      planId: "plan_1",
      requestId: "req_1",
      expectedRevision: 1,
      deliverableIds: ["del_1"],
      executionMode: "auto",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.run.id).toBe("run_new");
    expect(result.value.reused).toBe(false);
  });

  it("stale revision maps to error", async () => {
    mockFetch({
      ok: false,
      status: 409,
      error: "version_conflict",
      message: "stale plan revision",
      retryable: true,
    });

    const result = await createRun("prj_1", {
      planId: "plan_1",
      requestId: "req_1",
      expectedRevision: 0,
      deliverableIds: ["del_1"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("version_conflict");
    expect(result.retryable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// submitAction
// ---------------------------------------------------------------------------

describe("submitAction", () => {
  it("submits pause action successfully", async () => {
    mockFetch({
      ok: true,
      body: {
        run: {
          id: "run_1",
          status: "paused",
          revision: 1,
          updatedAtMs: 3000,
        },
      },
    });

    const result = await submitAction("prj_1", "run_1", "pause", "user request");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.run.status).toBe("paused");
  });
});

// ---------------------------------------------------------------------------
// fetchDecisions
// ---------------------------------------------------------------------------

describe("fetchDecisions", () => {
  it("returns pending decisions", async () => {
    mockFetch({
      ok: true,
      body: {
        decisions: [
          {
            decisionId: "dec_1",
            runId: "run_1",
            kind: "direction",
            question: "Approve the CTA style",
            snapshotHash: "abc123",
            status: "pending",
            answers: [],
            createdAtMs: 1000,
          },
        ],
      },
    });

    const result = await fetchDecisions("prj_1", "run_1");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    const fetchDecisionsValue = result.value;
    expect(fetchDecisionsValue.decisions).toHaveLength(1);
    expect(fetchDecisionsValue.decisions[0]!.kind).toBe("direction");
  });
});

// ---------------------------------------------------------------------------
// resolveDecision
// ---------------------------------------------------------------------------

describe("resolveDecision", () => {
  it("resolves decision successfully", async () => {
    mockFetch({
      ok: true,
      body: {
        decision: {
          decisionId: "dec_1",
          runId: "run_1",
          kind: "direction",
          question: "Approve the CTA style",
          snapshotHash: "abc123",
          status: "resolved",
          answers: [
            {
              resolution: "approved",
              payload: {},
              answeredBy: "usr_1",
              answeredAtMs: 2000,
            },
          ],
          createdAtMs: 1000,
        },
        reused: false,
      },
    });

    const result = await resolveDecision("prj_1", "run_1", {
      decisionId: "dec_1",
      resolution: "approved",
      answeredBy: "usr_1",
      displayedSnapshotHash: "abc123",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.decision.status).toBe("resolved");
  });
});

// ---------------------------------------------------------------------------
// fetchRunWithDecisions
// ---------------------------------------------------------------------------

describe("fetchRunWithDecisions", () => {
  it("fetches both run and decisions in parallel", async () => {
    mockFetch({
      ok: true,
      body: {
        view: {
          runId: "run_1",
          projectId: "prj_1",
          scenario: "ad_series",
          status: "running",
          revision: 0,
          planRef: { planId: "plan_1", revision: 1 },
          executionMode: "auto",
          expectedDeliverables: [],
          completedDeliverables: [],
          missingDeliverables: [],
          pendingDecisions: ["dec_1"],
          budgetView: {
            currency: null,
            reservedMinor: 0,
            actualMinor: 0,
            releasedMinor: 0,
            hasUnknownAmount: false,
            authorizationMinor: null,
          },
          blockedReason: null,
          eventsCursor: 0,
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
        events: [],
      },
    });
    mockFetch({
      ok: true,
      body: {
        decisions: [
          {
            decisionId: "dec_1",
            runId: "run_1",
            kind: "direction",
            question: "Approve?",
            snapshotHash: "abc",
            status: "pending",
            answers: [],
            createdAtMs: 1000,
          },
        ],
      },
    });

    const result = await fetchRunWithDecisions("prj_1", "run_1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.view.runId).toBe("run_1");
    expect(result.value.decisions).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Error mapping & recovery patterns
// ---------------------------------------------------------------------------

describe("isRetryable", () => {
  it("returns true for retryable errors", () => {
    expect(
      isRetryable({ ok: false, error: "version_conflict", status: 409, retryable: true }),
    ).toBe(true);
    expect(isRetryable({ ok: false, error: "network_error", status: 0, retryable: true })).toBe(
      true,
    );
    expect(isRetryable({ ok: false, error: "server_error", status: 503, retryable: true })).toBe(
      true,
    );
  });

  it("returns false for non-retryable errors", () => {
    expect(isRetryable({ ok: false, error: "invalid_input", status: 400, retryable: false })).toBe(
      false,
    );
    expect(isRetryable({ ok: false, error: "unauthorized", status: 403, retryable: false })).toBe(
      false,
    );
  });
});

describe("retryDelay", () => {
  it("increases delay with attempt number", () => {
    const delay1 = retryDelay(0, 1000);
    const delay2 = retryDelay(1, 1000);
    const delay3 = retryDelay(2, 1000);
    expect(delay2).toBeGreaterThan(delay1);
    expect(delay3).toBeGreaterThan(delay2);
  });

  it("caps at maxMs", () => {
    const delay = retryDelay(10, 1000, 5000);
    expect(delay).toBeLessThanOrEqual(5000);
  });
});

describe("withRetry", () => {
  it("returns first successful result", async () => {
    const fn = vi.fn(
      async (): Promise<ClientResponse<string>> => ({
        ok: true,
        value: "success",
      }),
    );

    const result = await withRetry(fn);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toBe("success");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on retryable errors", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: "network_error",
        status: 0,
        retryable: true,
      } as ClientResponse<string>)
      .mockResolvedValueOnce({
        ok: true,
        value: "recovered",
      } as ClientResponse<string>);

    const result = await withRetry(fn, { maxAttempts: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("stops on non-retryable errors", async () => {
    const fn = vi.fn().mockResolvedValueOnce({
      ok: false,
      error: "invalid_input",
      status: 400,
      retryable: false,
    } as ClientResponse<string>);

    const result = await withRetry(fn, { maxAttempts: 3 });
    expect(result.ok).toBe(false);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
