import { requestJson } from "@/lib/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  candidateDownloadFilename,
  commitMediaArchive,
  createCreationThread,
  fetchCreationTimelineRequests,
  isUploadedVersion,
  listCreationAssets,
  mediaVersionUrl,
  previewMediaArchive,
  submitGeneration,
  triggerMediaVersionDownload,
  uploadCreationAssets,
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
      scope: { kind: "private" },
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
        scope: { kind: "private" },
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

    const result = await createCreationThread({ kind: "private" });
    expect(result).toEqual({ id: "thr_42" });
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 500, body: null },
    });

    await expect(createCreationThread({ kind: "private" })).rejects.toThrow(
      "create_thread_failed_500",
    );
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
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("/api/creation/assets?"));
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("tab=session"));
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("threadId=thr_1"));
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(listCreationAssets({ tab: "session" })).rejects.toThrow("assets_failed_404");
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

    const calledUrl = mockRequestJson.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("cursor=cursor_abc");
    expect(calledUrl).toContain("limit=10");
    expect(calledUrl).toContain("requests=1");
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(fetchCreationTimelineRequests("thr_1")).rejects.toThrow("timeline_failed_404");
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

    await expect(previewMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_preview_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(previewMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_preview_failed_404");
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

    await expect(commitMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_commit_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 409, body: null },
    });

    await expect(commitMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_commit_failed_409");
  });
});

// ---------------------------------------------------------------------------
// uploadCreationAssets (F-015 scope-aware upload)
// ---------------------------------------------------------------------------

describe("uploadCreationAssets", () => {
  function file(name: string, type = "image/png"): File {
    return new File([new Uint8Array([1, 2, 3])], name, { type });
  }

  it("posts multipart to the scope-aware upload route with the private scope", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions: [] } });

    await uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] });

    expect(mockRequestJson).toHaveBeenCalledTimes(1);
    const [url, init] = mockRequestJson.mock.calls[0] ?? [];
    expect(url).toBe("/api/creation/assets/upload");
    expect(init?.method).toBe("POST");
    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("scopeKind")).toBe("private");
    expect(form.get("projectId")).toBeNull();
    expect(form.getAll("files")).toHaveLength(1);
  });

  it("sends the project id for a project scope and every picked file", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions: [] } });

    const files = [file("a.png"), file("b.mp4", "video/mp4")];
    await uploadCreationAssets({ scope: { kind: "project", projectId: "pj_9" }, files });

    const form = mockRequestJson.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get("scopeKind")).toBe("project");
    expect(form.get("projectId")).toBe("pj_9");
    expect(form.getAll("files")).toHaveLength(2);
  });

  it("never calls the route for an empty selection", async () => {
    const result = await uploadCreationAssets({ scope: { kind: "private" }, files: null });
    expect(result).toEqual([]);
    expect(mockRequestJson).not.toHaveBeenCalled();
  });

  it("returns the per-file results and surfaces HTTP failure", async () => {
    const versions = [
      { id: "mv_1", name: "a.png", size: 3, type: "image/png", mediaKind: "image", reused: false },
      { error: "file_too_large", name: "b.mp4" },
    ];
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions } });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).resolves.toEqual(versions);

    mockRequestJson.mockResolvedValue({ ok: false, failure: { status: 413, body: null } });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).rejects.toThrow("upload_failed_413");
  });

  it("tells stored versions apart from per-file rejections", () => {
    expect(
      isUploadedVersion({
        id: "mv_1",
        name: "a.png",
        size: 3,
        type: "image/png",
        mediaKind: "image",
        reused: false,
      }),
    ).toBe(true);
    expect(isUploadedVersion({ error: "unsupported_mime", name: "b.bin" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Authorized media URL + download command (F-016/F-017 共享下载 owner)
// ---------------------------------------------------------------------------

describe("mediaVersionUrl", () => {
  it("encodes the id into the authorized media entry", () => {
    expect(mediaVersionUrl("mv 1/2")).toBe("/api/media-versions/mv%201%2F2");
  });
});

describe("candidateDownloadFilename", () => {
  it("names the file by kind, ordinal and version, defaulting to media", () => {
    expect(
      candidateDownloadFilename({ mediaKind: "video", ordinal: 2, mediaVersionId: "mv_9" }),
    ).toBe("video-3-mv_9");
    expect(candidateDownloadFilename({ mediaKind: null, ordinal: 0, mediaVersionId: "mv_1" })).toBe(
      "media-1-mv_1",
    );
  });
});

describe("triggerMediaVersionDownload", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("clicks a same-origin anchor and removes it again (no leftover node)", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    triggerMediaVersionDownload("mv_1", "video-1-mv_1");

    expect(click).toHaveBeenCalledTimes(1);
    expect(document.querySelector("a")).toBeNull();
    click.mockRestore();
  });

  it("points the anchor at the authorized entry with the requested filename", () => {
    const seen: Array<{ href: string; download: string }> = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function capture(this: HTMLAnchorElement) {
        seen.push({ href: this.getAttribute("href") ?? "", download: this.download });
      });

    triggerMediaVersionDownload("mv_1");

    expect(seen).toEqual([{ href: "/api/media-versions/mv_1", download: "mv_1" }]);
    click.mockRestore();
  });
});
