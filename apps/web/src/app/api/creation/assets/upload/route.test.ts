import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E04-F03-017 route-level contract tests for the scope-aware upload.
 *
 * The route validates count/MIME/size and returns file metadata without
 * Data Root persistence (future integration). Only the cookie-session guard
 * is stubbed — the route handler runs real validation logic.
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { POST } = await import("./route");

const UPLOAD_URL = "http://localhost/api/creation/assets/upload";

function toNextRequest(body: BodyInit, headers?: Record<string, string>): Request {
  return new Request(UPLOAD_URL, {
    method: "POST",
    headers: { ...headers },
    body,
  });
}

function multipartRequest(files: File[]): Request {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  return toNextRequest(form);
}

describe("POST /api/creation/assets/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("accepts valid image, video and audio files and returns version metadata", async () => {
    const files = [
      new File(["png-data"], "photo.png", { type: "image/png" }),
      new File(["mp4-data"], "clip.mp4", { type: "video/mp4" }),
      new File(["mp3-data"], "voice.mp3", { type: "audio/mp3" }),
    ];
    const response = await POST(multipartRequest(files));
    expect(response.status).toBe(200);

    const body = (await response.json()) as { versions: unknown[] };
    expect(body.versions).toHaveLength(3);
    for (const version of body.versions) {
      const v = version as { id: string; name: string; size: number; type: string };
      expect(v).toHaveProperty("id");
      expect(v).toHaveProperty("name");
      expect(v).toHaveProperty("size");
      expect(v).toHaveProperty("type");
      expect(typeof v.id).toBe("string");
      expect(v.id).toMatch(/^v_\d+_[a-z0-9]+$/);
    }
    // Verify specific metadata
    const [png, mp4, mp3] = body.versions as Array<{
      id: string;
      name: string;
      size: number;
      type: string;
    }>;
    expect(png.name).toBe("photo.png");
    expect(png.type).toBe("image/png");
    expect(mp4.name).toBe("clip.mp4");
    expect(mp4.type).toBe("video/mp4");
    expect(mp3.name).toBe("voice.mp3");
    expect(mp3.type).toBe("audio/mp3");
  });

  it("rejects an empty file list with 400", async () => {
    const form = new FormData();
    const response = await POST(toNextRequest(form));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("invalid_file_count");
  });

  it("rejects more than 10 files with 400", async () => {
    const files = Array.from(
      { length: 11 },
      (_, i) => new File([String(i)], `f${i}.png`, { type: "image/png" }),
    );
    const response = await POST(multipartRequest(files));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("too_many_files");
  });

  it("rejects unsupported MIME types with a per-file error", async () => {
    const files = [
      new File(["ok"], "good.png", { type: "image/png" }),
      new File(["bad"], "doc.pdf", { type: "application/pdf" }),
      new File(["bad2"], "text.txt", { type: "text/plain" }),
    ];
    const response = await POST(multipartRequest(files));
    expect(response.status).toBe(200);

    const body = (await response.json()) as { versions: Array<{ error?: string; name: string }> };
    expect(body.versions).toHaveLength(3);

    const good = body.versions[0]!;
    expect(good).not.toHaveProperty("error");
    expect(good).toHaveProperty("id");

    const pdf = body.versions[1]!;
    expect(pdf.error).toBe("unsupported_mime");
    expect(pdf.name).toBe("doc.pdf");

    const txt = body.versions[2]!;
    expect(txt.error).toBe("unsupported_mime");
    expect(txt.name).toBe("text.txt");
  });

  it("rejects oversized files with a per-file error", async () => {
    // Video > 500MB
    const bigVideo = new File(
      [new Uint8Array(501 * 1024 * 1024 + 1)],
      "huge.mp4",
      { type: "video/mp4" },
    );
    // Image > 50MB
    const bigImage = new File(
      [new Uint8Array(51 * 1024 * 1024 + 1)],
      "huge.png",
      { type: "image/png" },
    );
    // Audio > 50MB
    const bigAudio = new File(
      [new Uint8Array(51 * 1024 * 1024 + 1)],
      "huge.mp3",
      { type: "audio/mp3" },
    );

    const response = await POST(multipartRequest([bigVideo, bigImage, bigAudio]));
    expect(response.status).toBe(200);

    const body = (await response.json()) as { versions: Array<{ error?: string; name: string }> };
    expect(body.versions).toHaveLength(3);

    for (const version of body.versions) {
      expect(version.error).toBe("file_too_large");
    }
    expect(body.versions[0]!.name).toBe("huge.mp4");
    expect(body.versions[1]!.name).toBe("huge.png");
    expect(body.versions[2]!.name).toBe("huge.mp3");
  });

  it("rejects a valid file within size limits", async () => {
    // Small video (1MB) — within 500MB limit
    const smallVideo = new File(
      [new Uint8Array(1024 * 1024)],
      "small.mp4",
      { type: "video/mp4" },
    );
    const response = await POST(multipartRequest([smallVideo]));
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      versions: Array<{ id?: string; error?: string; name: string }>;
    };
    expect(body.versions).toHaveLength(1);
    expect(body.versions[0]!).toHaveProperty("id");
    expect(body.versions[0]!).not.toHaveProperty("error");
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const files = [new File(["data"], "test.png", { type: "image/png" })];
    const response = await POST(multipartRequest(files));
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("unauthorized");
  });
});