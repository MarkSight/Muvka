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
import { redirectToLogin } from "./unauthorizedRedirect";

/**
 * I-04：客户端 API helper 的测试。
 *
 * 用 mock fetch 驱动每个函数，覆盖错误映射与重连/恢复模式。
 */

// 401 的登录跳转是副作用，替身掉之后按调用断言（纯逻辑契约在 unauthorizedRedirect.test.ts）。
vi.mock("./unauthorizedRedirect", () => ({ redirectToLogin: vi.fn() }));

// ── mock fetch 替身 ──────────────────────────────────────────────────────────

/** 排在下一个 fetch 调用上的响应；失败用例的 body 会按 `ok: false` 补成标准错误体。 */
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

// ── fetchRuns 用例 ───────────────────────────────────────────────────────────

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

  it("caller abort maps to silent aborted, not a retryable network error", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(
      new DOMException("The operation was aborted.", "AbortError"),
    );

    const result = await fetchRuns("prj_1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // 主动取消不算网络失败：code 独立、不标可重试，withRetry 也不会重试它。
    expect(result.error).toBe("aborted");
    expect(result.retryable).toBeUndefined();
    expect(result.status).toBe(0);
    expect(isRetryable(result)).toBe(false);
  });

  it("401 keeps identity semantics: unauthorized error plus login redirect", async () => {
    mockFetch({
      ok: false,
      status: 401,
      error: "unauthorized",
      message: "session expired",
    });

    const result = await fetchRuns("prj_1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("unauthorized");
    expect(result.status).toBe(401);
    expect(result.retryable).toBe(false);
    expect(isRetryable(result)).toBe(false);
    // 会话失效回登录页（终态同登出口径），且错误本身仍返回给调用方。
    expect(vi.mocked(redirectToLogin)).toHaveBeenCalledTimes(1);
  });

  it("does not redirect to login for non-401 failures", async () => {
    mockFetch({ ok: false, status: 404, error: "not_found" });

    await fetchRuns("prj_1");
    expect(vi.mocked(redirectToLogin)).not.toHaveBeenCalled();
  });
});

// ── fetchRun 用例 ────────────────────────────────────────────────────────────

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

// ── createRun 用例 ───────────────────────────────────────────────────────────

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

// ── submitAction 用例 ────────────────────────────────────────────────────────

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

// ── fetchDecisions 用例 ──────────────────────────────────────────────────────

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

// ── resolveDecision 用例 ─────────────────────────────────────────────────────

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

// ── fetchRunWithDecisions 用例 ───────────────────────────────────────────────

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

// ── 错误映射与重试模式 ──────────────────────────────────────────────────────────────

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
    // 主动取消即使 status 为 0 也不可重试：重试违背调用方的取消意图。
    expect(isRetryable({ ok: false, error: "aborted", status: 0 })).toBe(false);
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
