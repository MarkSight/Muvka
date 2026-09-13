import { afterEach, describe, expect, it, vi } from "vitest";
import { requestJson } from "@/lib/api";
import {
  commitMediaArchive,
  createCreationThread,
  fetchCreationTimelineRequests,
  listCreationAssets,
  previewMediaArchive,
  submitGeneration,
  validateGenerationDraft,
} from "./creationHomeClient";

// ---------------------------------------------------------------------------
// Mock requestJson so we control every call without touching the network.
// The imports above already reference the real module; vi.mock hoists a
// replacement so the wrapper functions exercise their result-unwrapping logic.
// ---------------------------------------------------------------------------
vi.mock("@/lib/api", () => ({
  requestJson: vi.fn(),
}));

const mockRequestJson = vi.mocked(requestJson);

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// validateGenerationDraft
// ---------------------------------------------------------------------------

describe("validateGenerationDraft", () => {
  it("returns data on success", async () => {
    const data = {
      valid: true as const,
      normalizedRecipe: { modality: "video" } as never,
      capabilities: [],
      allCapabilities: [],
      automaticAdjustments: [],
    };
    mockRequestJson.mockResolvedValue({ ok: true, data });

    const result = await validateGenerationDraft({
      scope: { kind: "session", sessionId: "sess_1" },
      recipe: { modality: "video" } as never,
    });

    expect(result).toBe(data);
    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/validate", {
      method: "POST",
      json: expect.objectContaining({ scope: expect.anything(), recipe: expect.anything() }),
    });
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: null },
    });

    await expect(
      validateGenerationDraft({
        scope: { kind: "session", sessionId: "sess_1" },
        recipe: { modality: "video" } as never,
      }),
    ).rejects.toThrow("validate_failed_422");
  });
});

// ---------------------------------------------------------------------------
// submitGeneration
// ---------------------------------------------------------------------------

describe("submitGeneration", () => {
  const input = {
    threadId: "thr_1",
    recipe: { modality: "video" } as never,
    requestId: "req_1",
  };

  it("returns ok with data on successful submission", async () => {
    const data = {
      requestId: "req_1",
      attemptId: "att_1",
      taskId: "tsk_1",
      threadId: "thr_1",
      reused: false,
      normalizedRecipe: { modality: "video" },
    };
    mockRequestJson.mockResolvedValue({ ok: true, data });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({ ok: true, data });
  });

  it("returns request_failed when 2xx body misses required fields", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { requestId: "req_1" }, // missing attemptId
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 200 },
    });
  });

  it("returns request_failed on network failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 0, body: null },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 0 },
    });
  });

  it("returns capability_conflict on 422 capability_conflict", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: { error: "capability_conflict", conflicts: [{ code: "incompatible" }] },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "capability_conflict", conflicts: [{ code: "incompatible" }] },
    });
  });

  it("returns invalid_recipe on 422 invalid_recipe", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: { error: "invalid_recipe" } },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "invalid_recipe" },
    });
  });

  it("returns input_version on input_version_missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: { error: "input_version_missing", mediaVersionId: "mv_1" },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "input_version", mediaVersionId: "mv_1" },
    });
  });

  it("returns idempotency_conflict on 409 idempotency_conflict", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 409,
        body: { error: "idempotency_conflict" },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "idempotency_conflict" },
    });
  });

  it("returns request_failed for unhandled error kinds", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 500, body: { error: "server_meltdown" } },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 500 },
    });
  });
});

// ---------------------------------------------------------------------------
// createCreationThread
// ---------------------------------------------------------------------------

describe("createCreationThread", () => {
  it("returns { id } from thread response", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { thread: { id: "thr_42" } },
    });

    const result = await createCreationThread({
      kind: "session",
      sessionId: "sess_1",
    });
    expect(result).toEqual({ id: "thr_42" });
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 500, body: null },
    });

    await expect(
      createCreationThread({ kind: "session", sessionId: "sess_1" }),
    ).rejects.toThrow("create_thread_failed_500");
  });
});

// ---------------------------------------------------------------------------
// listCreationAssets
// ---------------------------------------------------------------------------

describe("listCreationAssets", () => {
  it("returns data on success and builds correct URL", async () => {
    const page = { items: [], nextCursor: null };
    mockRequestJson.mockResolvedValue({ ok: true, data: page });

    const result = await listCreationAssets({
      tab: "session",
      threadId: "thr_1",
      limit: 20,
    });

    expect(result).toBe(page);
    expect(mockRequestJson).toHaveBeenCalledWith(
      expect.stringContaining("/api/creation/assets?"),
    );
    expect(mockRequestJson).toHaveBeenCalledWith(
      expect.stringContaining("tab=session"),
    );
    expect(mockRequestJson).toHaveBeenCalledWith(
      expect.stringContaining("threadId=thr_1"),
    );
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(
      listCreationAssets({ tab: "session" }),
    ).rejects.toThrow("assets_failed_404");
  });
});

// ---------------------------------------------------------------------------
// fetchCreationTimelineRequests
// ---------------------------------------------------------------------------

describe("fetchCreationTimelineRequests", () => {
  it("returns data on success", async () => {
    const page = {
      thread: {},
      requests: { items: [], nextCursor: null },
    };
    mockRequestJson.mockResolvedValue({ ok: true, data: page });

    const result = await fetchCreationTimelineRequests("thr_1");
    expect(result).toBe(page);
  });

  it("includes cursor and limit params", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { thread: {}, requests: { items: [], nextCursor: null } },
    });

    await fetchCreationTimelineRequests("thr_1", "cursor_abc", 10);

    const calledUrl = mockRequestJson.mock.calls[0][0] as string;
    expect(calledUrl).toContain("cursor=cursor_abc");
    expect(calledUrl).toContain("limit=10");
    expect(calledUrl).toContain("requests=1");
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(
      fetchCreationTimelineRequests("thr_1"),
    ).rejects.toThrow("timeline_failed_404");
  });
});

// ---------------------------------------------------------------------------
// previewMediaArchive
// ---------------------------------------------------------------------------

describe("previewMediaArchive", () => {
  const preview = {
    mediaVersionId: "mv_1",
    targetProjectId: "pj_1",
    targetScopeId: "sc_1",
    newMembership: true,
    noByteCopy: false,
    lineageVersionIds: ["mv_0"],
  };

  it("returns the preview on success", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { preview },
    });

    const result = await previewMediaArchive("mv_1", "pj_1");
    expect(result).toEqual(preview);
  });

  it("throws when preview field is missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: {},
    });

    await expect(
      previewMediaArchive("mv_1", "pj_1"),
    ).rejects.toThrow("archive_preview_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(
      previewMediaArchive("mv_1", "pj_1"),
    ).rejects.toThrow("archive_preview_failed_404");
  });
});

// ---------------------------------------------------------------------------
// commitMediaArchive
// ---------------------------------------------------------------------------

describe("commitMediaArchive", () => {
  const commit = {
    mediaVersionId: "mv_1",
    targetScopeId: "sc_1",
    membershipId: "mem_1",
    reused: false,
    lineageCommitted: 1,
  };

  it("returns the commit on success", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { commit },
    });

    const result = await commitMediaArchive("mv_1", "pj_1");
    expect(result).toEqual(commit);
  });

  it("throws when commit field is missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: {},
    });

    await expect(
      commitMediaArchive("mv_1", "pj_1"),
    ).rejects.toThrow("archive_commit_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 409, body: null },
    });

    await expect(
      commitMediaArchive("mv_1", "pj_1"),
    ).rejects.toThrow("archive_commit_failed_409");
  });
});