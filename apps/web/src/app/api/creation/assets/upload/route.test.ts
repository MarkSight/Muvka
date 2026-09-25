import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  serverContext: vi.fn(),
  resolveCreationScope: vi.fn(),
  ensureScopeMembership: vi.fn(),
  materializeMediaVersion: vi.fn(),
  requireProject: vi.fn(),
  discardStoredFile: vi.fn(),
  storeBytes: vi.fn(),
}));

vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));
vi.mock("@/lib/server/dataObjects/creationThreadCommands", () => ({
  resolveCreationScope: mocks.resolveCreationScope,
}));
vi.mock("@/lib/server/dataObjects/mediaVersionCommands", () => ({
  ensureScopeMembership: mocks.ensureScopeMembership,
  materializeMediaVersion: mocks.materializeMediaVersion,
}));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/storage", () => ({
  discardStoredFile: mocks.discardStoredFile,
  storeBytes: mocks.storeBytes,
}));

const { POST } = await import("./route");
const { matchesDeclaredMediaType } = await import("@/lib/server/mediaSignature");

function uploadRequest(files: File[], fields: Record<string, string> = {}): Request {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  for (const file of files) form.append("files", file);
  return new Request("http://localhost/api/creation/assets/upload", {
    method: "POST",
    body: form,
  });
}

function bytesFile(bytes: number[], name: string, type: string): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MP4 = [0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];
const MP3 = [0x49, 0x44, 0x33, 4, 0, 0];

describe("POST /api/creation/assets/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.serverContext.mockReturnValue({ db: { marker: "db" } });
    mocks.resolveCreationScope.mockReturnValue({
      ok: true,
      value: { id: "scs_private", kind: "private", projectId: null },
      changes: [],
    });
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
    mocks.storeBytes.mockReturnValue("data:storage/images/obj.png");
    mocks.materializeMediaVersion.mockReturnValue({ id: "mdv_1", reused: false });
    mocks.ensureScopeMembership.mockReturnValue({
      ok: true,
      membershipId: "mam_1",
      reused: false,
    });
  });

  it("materializes valid image, video and audio files into the selected scope", async () => {
    const response = await POST(
      uploadRequest([
        bytesFile(PNG, "photo.png", "image/png"),
        bytesFile(MP4, "clip.mp4", "video/mp4"),
        bytesFile(MP3, "voice.mp3", "audio/mpeg"),
      ]),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      versions: Array<{ id?: string; mediaKind?: string }>;
    };
    expect(body.versions).toHaveLength(3);
    expect(body.versions.map((item) => item.mediaKind)).toEqual(["image", "video", "audio"]);
    expect(mocks.materializeMediaVersion).toHaveBeenCalledTimes(3);
    expect(mocks.ensureScopeMembership).toHaveBeenCalledTimes(3);
    // 20260925 反馈: the @ reference menu shows the original file name, so the
    // upload must persist it as the version's displayName.
    expect(mocks.materializeMediaVersion.mock.calls[0]?.[1]).toMatchObject({
      displayName: "photo.png",
    });
  });

  it("regression: chunked multipart stops at the total budget (2026-09-21)", async () => {
    // docs/fixlog/2026-09-21-eight-fixes.md; reuse chunks, do not allocate a giant file.
    const chunk = new Uint8Array(1024 * 1024);
    let pulls = 0;
    const input = new Request("http://localhost/api/creation/assets/upload", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=audit" },
      body: new ReadableStream({
        pull(controller) {
          if (pulls++ < 514) controller.enqueue(chunk);
          else controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    const response = await POST(input);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload_too_large" });
    expect(mocks.storeBytes).not.toHaveBeenCalled();
  });

  it("resolves project scope only after the shared project guard succeeds", async () => {
    const response = await POST(
      uploadRequest([bytesFile(PNG, "photo.png", "image/png")], {
        scopeKind: "project",
        projectId: "prj_1",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.requireProject).toHaveBeenCalledWith("prj_1");
    expect(mocks.resolveCreationScope).toHaveBeenCalledWith(expect.anything(), "usr_1", {
      kind: "project",
      projectId: "prj_1",
    });

    mocks.requireProject.mockResolvedValue(null);
    expect(
      (
        await POST(
          uploadRequest([bytesFile(PNG, "photo.png", "image/png")], {
            scopeKind: "project",
            projectId: "prj_1",
          }),
        )
      ).status,
    ).toBe(404);
  });

  it("rejects empty, excessive and malformed scope input", async () => {
    expect(await (await POST(uploadRequest([]))).json()).toEqual({ error: "invalid_file_count" });

    expect(
      await (
        await POST(
          uploadRequest(
            Array.from({ length: 11 }, (_, index) => bytesFile(PNG, `${index}.png`, "image/png")),
          ),
        )
      ).json(),
    ).toEqual({ error: "too_many_files" });

    expect(
      await (
        await POST(
          uploadRequest([bytesFile(PNG, "photo.png", "image/png")], { scopeKind: "project" }),
        )
      ).json(),
    ).toEqual({ error: "invalid_scope" });
  });

  it("returns per-file failures for MIME, signature, size and filename", async () => {
    const oversized = bytesFile(MP4, "huge.mp4", "video/mp4");
    Object.defineProperty(oversized, "size", { value: 500 * 1024 * 1024 + 1 });

    const form = new FormData();
    form.append("files", bytesFile([1, 2, 3], "doc.pdf", "application/pdf"));
    form.append("files", bytesFile([1, 2, 3], "fake.png", "image/png"));
    form.append("files", oversized);
    form.append("files", bytesFile(PNG, "../escape.png", "image/png"));

    // Preserve the size override at the parser boundary, after bounded reading.
    // Native multipart parsing would recompute size from serialized bytes.
    const request = uploadRequest([bytesFile(PNG, "placeholder.png", "image/png")]);
    vi.spyOn(Response.prototype, "formData").mockResolvedValueOnce(form);

    const response = await POST(request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { versions: Array<{ error: string }> };
    expect(body.versions.map((item) => item.error)).toEqual([
      "unsupported_mime",
      "spoofed_mime",
      "file_too_large",
      "invalid_filename",
    ]);
    expect(mocks.storeBytes).not.toHaveBeenCalled();
  });

  it("deduplicates immutable versions and discards the redundant staged object", async () => {
    mocks.materializeMediaVersion.mockReturnValue({ id: "mdv_existing", reused: true });

    const body = (await (
      await POST(uploadRequest([bytesFile(PNG, "photo.png", "image/png")]))
    ).json()) as { versions: Array<{ id: string; reused: boolean }> };
    expect(body.versions[0]).toMatchObject({ id: "mdv_existing", reused: true });
    expect(mocks.discardStoredFile).toHaveBeenCalledWith("data:storage/images/obj.png");
  });

  it("cleans staged bytes when materialization fails", async () => {
    mocks.materializeMediaVersion.mockImplementation(() => {
      throw new Error("db failed");
    });

    const body = (await (
      await POST(uploadRequest([bytesFile(PNG, "photo.png", "image/png")]))
    ).json()) as { versions: Array<{ error: string }> };
    expect(body.versions[0]).toEqual({ error: "storage_error", name: "photo.png" });
    expect(mocks.discardStoredFile).toHaveBeenCalled();
  });

  it("keeps bytes owned by a materialized version when membership creation fails", async () => {
    mocks.ensureScopeMembership.mockReturnValue({ ok: false, kind: "scope_not_found" });

    const body = (await (
      await POST(uploadRequest([bytesFile(PNG, "photo.png", "image/png")]))
    ).json()) as { versions: Array<{ error: string }> };
    expect(body.versions[0]).toEqual({ error: "storage_error", name: "photo.png" });
    expect(mocks.discardStoredFile).not.toHaveBeenCalled();
  });

  it("checks authentication before parsing the body", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await POST(
      new Request("http://localhost/api/creation/assets/upload", { method: "POST" }),
    );
    expect(response.status).toBe(401);
  });
});

describe("matchesDeclaredMediaType", () => {
  it("accepts representative signatures and rejects a spoofed declaration", () => {
    expect(matchesDeclaredMediaType(new Uint8Array(PNG), "image/png")).toBe(true);
    expect(matchesDeclaredMediaType(new Uint8Array(MP4), "video/mp4")).toBe(true);
    expect(matchesDeclaredMediaType(new Uint8Array(MP3), "audio/mpeg")).toBe(true);
    expect(matchesDeclaredMediaType(new Uint8Array([1, 2, 3]), "image/png")).toBe(false);
  });
});
