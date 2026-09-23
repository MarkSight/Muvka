import { afterEach, describe, expect, it, vi } from "vitest";
import { api, categorizeHttpStatus, requestJson } from "./api";
import { clearActivitiesForTest, isActivityBusy } from "./client/activity";

describe("api activity integration", () => {
  afterEach(() => {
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

// ---------------------------------------------------------------------------
// requestJson tests
// ---------------------------------------------------------------------------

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
  afterEach(() => {
    clearActivitiesForTest();
    vi.unstubAllGlobals();
  });

  // ── Successful 2xx response with typed body ──────────────────────────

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

  // ── 401 response ─────────────────────────────────────────────────────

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

  // ── 404 response ─────────────────────────────────────────────────────

  it("returns not_found failure on 404", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    const result = await requestJson("/api/not-exist");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(404);
      expect(categorizeHttpStatus(result.failure.status)).toBe("not_found");
    }
  });

  // ── 409 response with error body ─────────────────────────────────────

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

  // ── 422 response with validation error body ──────────────────────────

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

  // ── 5xx response ─────────────────────────────────────────────────────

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

  // ── AbortError ───────────────────────────────────────────────────────

  it("does not throw and returns failure on AbortError", async () => {
    const abortError = new DOMException("The operation was aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    // Should NOT throw — treat as intentional cancel.
    await expect(requestJson("/api/test")).resolves.not.toThrow();

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── Network unreachable (fetch throws) ───────────────────────────────

  it("returns network failure when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── Invalid JSON body (2xx) ──────────────────────────────────────────

  it("returns failure when 2xx body is not valid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not-json", { status: 200 })));

    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  // ── Invalid JSON body (non-2xx) ──────────────────────────────────────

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

  // ── GET request sends no body ────────────────────────────────────────

  it("sends a GET request when no json payload is provided", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson("/api/test");

    expect(fetchMock).toHaveBeenCalledWith("/api/test", expect.objectContaining({ method: "GET" }));
  });

  // ── POST sends JSON body ─────────────────────────────────────────────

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

  // ── multipart bodies keep the browser-generated boundary ─────────────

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
