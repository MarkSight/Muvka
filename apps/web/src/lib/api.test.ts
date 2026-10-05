import { afterEach, describe, expect, it, vi } from "vitest";
import { api, categorizeHttpStatus, requestJson } from "./api";
import { clearActivitiesForTest, isActivityBusy } from "./client/activity";

describe("api activity integration", () => {
  afterEach(() => {
    // 每个用例后清空活动总线：上一个用例没结束的 busy 计数会污染下一个用例。
    clearActivitiesForTest();
    vi.unstubAllGlobals();
  });

  it("marks generation requests busy until the request settles", async () => {
    let resolveFetch: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const request = api("/api/projects/p1/assets/generate", {
      method: "POST",
      json: { assetIds: ["ast_1"] },
    });

    expect(isActivityBusy("image")).toBe(true);

    resolveFetch(new Response(JSON.stringify({ taskIds: ["tsk_1"] }), { status: 200 }));
    await request;

    expect(isActivityBusy("image")).toBe(false);
  });
});

// ── requestJson 用例 ─────────────────────────────────────────────────────────

describe("categorizeHttpStatus", () => {
  it('returns "network_unreachable" for status 0', () => {
    expect(categorizeHttpStatus(0)).toBe("network_unreachable");
  });

  it('returns "unauthorized" for 401', () => {
    expect(categorizeHttpStatus(401)).toBe("unauthorized");
  });

  it('returns "not_found" for 404', () => {
    expect(categorizeHttpStatus(404)).toBe("not_found");
  });

  it('returns "conflict" for 409', () => {
    expect(categorizeHttpStatus(409)).toBe("conflict");
  });

  it('returns "validation_error" for 422', () => {
    expect(categorizeHttpStatus(422)).toBe("validation_error");
  });

  it('returns "server_error" for 5xx statuses', () => {
    expect(categorizeHttpStatus(500)).toBe("server_error");
    expect(categorizeHttpStatus(502)).toBe("server_error");
    expect(categorizeHttpStatus(503)).toBe("server_error");
  });

  it('returns "unknown" for unhandled statuses', () => {
    expect(categorizeHttpStatus(200)).toBe("unknown");
    expect(categorizeHttpStatus(302)).toBe("unknown");
    expect(categorizeHttpStatus(418)).toBe("unknown");
    expect(categorizeHttpStatus(403)).toBe("unknown");
  });
});

describe("requestJson", () => {
  // 回归来源：docs/fixlog/2026-10-05-personal-model-delete.md。
  it("regression: 自定义连接删除204空响应应视为成功（2026-10-05）", async () => {
    const response = new Response(null, { status: 204 });
    const parse = vi.spyOn(response, "json");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(
      requestJson<null>("/api/me/providers/personal_ark", { method: "DELETE" }),
    ).resolves.toEqual({ ok: true, data: null });
    expect(parse).not.toHaveBeenCalled();
  });

  afterEach(() => {
    clearActivitiesForTest();
    vi.unstubAllGlobals();
  });

  // ── 2xx 成功且响应体有类型 ──────────────────────────────────────────────────────────

  it("returns data on successful 2xx with typed body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ id: "abc", value: 42 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    type TestData = { id: string; value: number };
    const result = await requestJson<TestData>("/api/test");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({ id: "abc", value: 42 });
    }
  });

  it("marks activity busy until settled on success", async () => {
    let resolveFetch: (r: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const promise = requestJson("/api/projects/p1/assets/generate", {
      method: "POST",
      json: { assetIds: ["ast_1"] },
    });

    expect(isActivityBusy("image")).toBe(true);

    resolveFetch(new Response(JSON.stringify({ taskIds: ["tsk_1"] }), { status: 200 }));
    await promise;

    expect(isActivityBusy("image")).toBe(false);
  });

  // ── 401 响应 ─────────────────────────────────────────────────────────────────

  it("returns unauthorized failure on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "token expired" }), {
          status: 401,
        }),
      ),
    );

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(401);
      expect(result.failure.body).toEqual({ error: "token expired" });
      expect(categorizeHttpStatus(result.failure.status)).toBe("unauthorized");
    }
  });

  // ── 404 响应 ─────────────────────────────────────────────────────────────────

  it("returns not_found failure on 404", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    const result = await requestJson("/api/not-exist");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(404);
      expect(categorizeHttpStatus(result.failure.status)).toBe("not_found");
    }
  });

  // ── 409 响应且带错误体 ────────────────────────────────────────────────────────────

  it("returns conflict failure on 409 with structured error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "version_mismatch",
            currentVersion: 3,
            expectedVersion: 2,
          }),
          { status: 409 },
        ),
      ),
    );

    type ConflictBody = { error: string; currentVersion: number; expectedVersion: number };
    const result = await requestJson<unknown, ConflictBody>("/api/resource");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(409);
      expect(result.failure.body?.error).toBe("version_mismatch");
      expect(result.failure.body?.currentVersion).toBe(3);
      expect(categorizeHttpStatus(result.failure.status)).toBe("conflict");
    }
  });

  // ── 422 响应且带校验错误体 ──────────────────────────────────────────────────────────

  it("returns validation_error failure on 422 with error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "validation_failed",
            fields: [{ name: "title", message: "is required" }],
          }),
          { status: 422 },
        ),
      ),
    );

    type ValidationBody = { error: string; fields: Array<{ name: string; message: string }> };
    const result = await requestJson<unknown, ValidationBody>("/api/resource");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(422);
      expect(result.failure.body?.error).toBe("validation_failed");
      expect(result.failure.body?.fields).toHaveLength(1);
      expect(categorizeHttpStatus(result.failure.status)).toBe("validation_error");
    }
  });

  // ── 5xx 响应 ─────────────────────────────────────────────────────────────────

  it("returns server_error failure on 5xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "internal error" }), {
          status: 500,
        }),
      ),
    );

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(500);
      expect(categorizeHttpStatus(result.failure.status)).toBe("server_error");
    }
  });

  // ── AbortError 取消 ──────────────────────────────────────────────────────────

  it("does not throw and returns failure on AbortError", async () => {
    const abortError = new DOMException("The operation was aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    // 不得抛出：Abort 按用户主动取消处理。
    await expect(requestJson("/api/test")).resolves.not.toThrow();

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── 网络不可达（fetch 抛出） ────────────────────────────────────────────────────────

  it("returns network failure when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── 2xx 但响应体不是合法 JSON ──────────────────────────────────────────────────────

  it("returns failure when 2xx body is not valid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not-json", { status: 200 })));

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── 非 2xx 且响应体不是合法 JSON ────────────────────────────────────────────────────

  it("returns failure with original status when non-2xx body is not valid JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("internal error", { status: 500 })),
    );

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(500);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── GET 请求不带请求体 ────────────────────────────────────────────────────────────

  it("sends a GET request when no json payload is provided", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson("/api/test");

    expect(fetchMock).toHaveBeenCalledWith("/api/test", expect.objectContaining({ method: "GET" }));
  });

  // ── POST 发送 JSON 请求体 ───────────────────────────────────────────────────────

  it("sends a POST with JSON body when json payload is provided", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson("/api/test", {
      method: "POST",
      json: { name: "test" },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/test",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "test" }),
      }),
    );
  });

  // ── multipart 请求体保留浏览器生成的 boundary ─────────────────────────────────────────

  it("omits the JSON Content-Type for a FormData body (D-011 upload)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ versions: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const form = new FormData();
    form.set("scopeKind", "private");
    form.append("files", new File([new Uint8Array([1])], "a.png", { type: "image/png" }));

    const result = await requestJson("/api/creation/assets/upload", {
      method: "POST",
      body: form,
    });

    expect(result.ok).toBe(true);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBe(form);
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBeUndefined();
  });

  it("still sends the JSON Content-Type for a string body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson("/api/test", { method: "POST", body: "raw" });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });
});
