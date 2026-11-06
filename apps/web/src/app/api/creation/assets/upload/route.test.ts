import { readFileSync } from "node:fs";
import { join } from "node:path";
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

/** 造一个 multipart 上传请求：`files` 全部挂到 `files` 字段，`fields` 是作用域等文本字段。 */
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

// 三种容器的魔数前缀，够 `matchesDeclaredMediaType` 认出类型即可：
// PNG 的 8 字节签名、MP4 的 `ftyp` + `isom` box、MP3 的 `ID3` 标签头。
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MP4 = [0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];
const MP3 = [0x49, 0x44, 0x33, 4, 0, 0];

describe("POST /api/creation/assets/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUserId.mockResolvedValue("usr_1");
    // route 只把 `db` 当不透明句柄往下传，所以这里给个标记对象就够，不需要真库。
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
    // 20260925 反馈：`@` 引用菜单要显示原始文件名，所以上传必须把它落到版本的 displayName 上。
    expect(mocks.materializeMediaVersion.mock.calls[0]?.[1]).toMatchObject({
      displayName: "photo.png",
    });
  });

  it("regression: chunked multipart stops at the total budget (2026-09-21)", async () => {
    // 原始失败见 docs/fixlog/2026-09-21-eight-fixes.md（F2/F5）：旧实现先 `request.formData()`
    // 解析全文、超限后还继续排空攻击者的流等 EOF，等于把整份正文收下。契约是读到总量预算立即
    // 停并回 413 `payload_too_large`，一个字节都不落盘。
    // 用同一个 1 MiB 缓冲反复投喂 514 片（514 MiB > 512 MiB 的 `MAX_GENERATED_MEDIA_BYTES`），
    // 既不分配巨型 body，也不需要 `content-length` 这条快速路径。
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

    // 先用一个正常请求过有界读取那一关，再在解析边界把 `formData()` 换成预置表单：
    // 原生 multipart 解析会按序列化字节重算 size，`oversized` 上改写的 size 会被抹掉，
    // 只有在这条边界替换才能保住「单文件超限」这个夹具条件。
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
    // 版本不可变：内容相同就复用既有行（`reused: true`），这次暂存的对象是冗余的，必须清掉。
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
    // 与上一个用例相反：版本行已落库、字节已归它所有，挂作用域失败时不能删字节，
    // 否则会留下一个指向不存在文件的版本。失败只报 `storage_error` 给这一个文件。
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

describe("upload policy ownership (D-1102)", () => {
  it("admission constants come from mediaUploadPolicy, with no local copy in the route", () => {
    const source = readFileSync(join(__dirname, "route.ts"), "utf8");
    expect(source).toContain('from "@/lib/server/mediaUploadPolicy"');
    for (const local of [
      "const MIME_KIND",
      "const MAX_VIDEO_BYTES",
      "const MAX_IMAGE_AUDIO_BYTES",
      "function validFilename",
      "function storageCategory",
    ]) {
      expect(source).not.toContain(local);
    }
  });
});
