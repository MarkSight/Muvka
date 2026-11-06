/**
 * 兼容预览路由（D-1118）：项目媒体与媒体版本两条同构路径的 ready / not_needed / unavailable / queued，
 * GET 只按服务端由源路径算出的缓存键提供副本，外来路径一律 404。
 *
 * 真实依赖：内存 SQLite + R: 下的 Data Root + 真实文件；任务中心、探测与项目授权判定是替身。
 */
import { basename } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  db: null as unknown,
  userId: "usr_1" as string | null,
  canRead: true,
  createOrReuseActive: vi.fn(),
  facts: new Map<string, unknown>(),
}));

await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/E06-media-compat-route";
  mkdirSync(base, { recursive: true });
  process.env.MUVKA_DATA_DIR = mkdtempSync(join(base, "root-"));
});

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: fixture.db,
    taskCenter: { createOrReuseActive: fixture.createOrReuseActive },
  }),
}));
vi.mock("@/lib/server/mediaPathPolicy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/mediaPathPolicy")>()),
  canReadProjectMediaRef: () => fixture.canRead,
}));
vi.mock("@/lib/server/deliveryMediaProbe", () => ({
  probeDeliveryMedia: async ({ mediaPath }: { mediaPath: string }) => {
    const facts = fixture.facts.get(basename(mediaPath));
    return facts ? { status: "available", facts } : { status: "unavailable" };
  },
}));

const { createDb, creationScopes, projects, resolveDataPath, runMigrations, users } = await import(
  "@muvka/db"
);
const { mkdirSync, writeFileSync } = await import("node:fs");
const { dirname, join } = await import("node:path");
const { materializeMediaVersion } = await import("@/lib/server/dataObjects/mediaVersionCommands");
const { compatPreviewCacheKey, compatPreviewPath } = await import("@/lib/server/mediaCompat");
const { statSync } = await import("node:fs");
const { POST, GET } = await import("./route");
const versionRoute = await import("@/app/api/media-versions/[id]/compat/route");

type Db = ReturnType<typeof createDb>;

const SAFE_FACTS = {
  container: ["mov", "mp4", "m4a"],
  video: { present: true, codec: "h264", pixelFormat: "yuv420p" },
  audio: { present: true, codec: "aac" },
};
const TEN_BIT_FACTS = {
  ...SAFE_FACTS,
  video: { present: true, codec: "h264", pixelFormat: "yuv420p10le" },
};

const ctx = (projectId = "prj_1") => ({ params: Promise.resolve({ projectId }) });
const post = (body: unknown, projectId?: string) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId),
  );
const get = (path: string, headers: Record<string, string> = {}) =>
  GET(new Request(`http://x/?path=${encodeURIComponent(path)}`, { headers }), ctx());

function media(ref: string, bytes: string | Buffer = ref) {
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, bytes);
  const stat = statSync(full);
  return { ref, full, size: stat.size, mtimeMs: stat.mtimeMs };
}

function previewFor(ref: string, kind: "video" | "image" | "audio", bytes = "PREVIEWBYTES") {
  const source = media(ref);
  const key = compatPreviewCacheKey({
    dataRef: ref,
    size: source.size,
    mtimeMs: source.mtimeMs,
  });
  const path = compatPreviewPath(fixture.db as never, key, kind);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { key, path };
}

beforeEach(() => {
  const db: Db = createDb(":memory:");
  runMigrations(db);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "P",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  fixture.db = db;
  fixture.userId = "usr_1";
  fixture.canRead = true;
  fixture.facts.clear();
  fixture.createOrReuseActive.mockReset();
  fixture.createOrReuseActive.mockImplementation(() => ({ reused: false, task: { id: "tsk_1" } }));
});

describe("POST media/compat", () => {
  it("rejects a bad body and hides foreign projects", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ path: "storage/videos/a.mov", extra: 1 })).status).toBe(400);
    fixture.userId = "someone";
    media("storage/videos/a.mov");
    expect((await post({ path: "storage/videos/a.mov" })).status).toBe(404);
  });

  it("answers 404 for unreadable paths: not authorized, missing, outside the data root", async () => {
    media("storage/videos/a.mov");
    fixture.canRead = false;
    expect((await post({ path: "storage/videos/a.mov" })).status).toBe(404);
    fixture.canRead = true;
    expect((await post({ path: "storage/videos/nope.mov" })).status).toBe(404);
    expect((await post({ path: "../../outside.mov" })).status).toBe(404);
    expect(fixture.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("returns not_needed for browser-safe media and never queues", async () => {
    media("storage/videos/safe.mp4");
    fixture.facts.set("safe.mp4", SAFE_FACTS);
    const response = await post({ path: "storage/videos/safe.mp4" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "not_needed" });
    media("storage/images/ok.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    expect(await (await post({ path: "storage/images/ok.png" })).json()).toEqual({
      status: "not_needed",
    });
    expect(fixture.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("returns unavailable when the probe cannot read the file or the type is unknown", async () => {
    media("storage/videos/mystery.mov");
    expect(await (await post({ path: "storage/videos/mystery.mov" })).json()).toEqual({
      status: "unavailable",
    });
    media("storage/videos/readme.xyz");
    expect(await (await post({ path: "storage/videos/readme.xyz" })).json()).toEqual({
      status: "unavailable",
    });
  });

  it("queues a conversion for 10-bit video and tiff images with a server-computed key", async () => {
    const source = media("storage/videos/ten.mov");
    fixture.facts.set("ten.mov", TEN_BIT_FACTS);
    const response = await post({ path: "storage/videos/ten.mov" });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "queued", taskId: "tsk_1" });
    const input = fixture.createOrReuseActive.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      projectId: "prj_1",
      type: "media_compat_preview",
      model: null,
      payload: {
        kind: "video",
        sourceRef: "storage/videos/ten.mov",
        cacheKey: compatPreviewCacheKey({
          dataRef: "storage/videos/ten.mov",
          size: source.size,
          mtimeMs: source.mtimeMs,
        }),
      },
    });

    media("storage/images/scan.tiff", Buffer.from("II*\0....", "latin1"));
    expect((await post({ path: "storage/images/scan.tiff" })).status).toBe(202);
    expect(fixture.createOrReuseActive.mock.calls[1]?.[0].payload.kind).toBe("image");
  });

  it("returns ready without queueing when the preview already exists", async () => {
    previewFor("storage/videos/ten.mov", "video");
    fixture.facts.set("ten.mov", TEN_BIT_FACTS);
    expect(await (await post({ path: "storage/videos/ten.mov" })).json()).toEqual({
      status: "ready",
    });
    expect(fixture.createOrReuseActive).not.toHaveBeenCalled();
  });
});

describe("GET media/compat", () => {
  it("answers preview_not_ready until the copy exists and ignores a client supplied key", async () => {
    media("storage/videos/ten.mov");
    const response = await get("storage/videos/ten.mov");
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("preview_not_ready");
    const withKey = await GET(
      new Request(
        `http://x/?path=${encodeURIComponent("storage/videos/ten.mov")}&key=${"0".repeat(64)}`,
      ),
      ctx(),
    );
    expect(withKey.status).toBe(404);
  });

  it("serves the copy with Range and ETag, authorized by the source path", async () => {
    const { path } = previewFor("storage/videos/ten.mov", "video", "0123456789");
    expect(path.endsWith(".mp4")).toBe(true);
    const full = await get("storage/videos/ten.mov");
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("video/mp4");
    expect(await full.text()).toBe("0123456789");
    const range = await get("storage/videos/ten.mov", { range: "bytes=2-4" });
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 2-4/10");
    expect(await range.text()).toBe("234");
    const etag = full.headers.get("ETag") ?? "";
    expect((await get("storage/videos/ten.mov", { "if-none-match": etag })).status).toBe(304);
    fixture.canRead = false;
    expect((await get("storage/videos/ten.mov")).status).toBe(404);
  });

  it("requires a path and hides foreign projects", async () => {
    expect((await GET(new Request("http://x/"), ctx())).status).toBe(400);
    fixture.userId = "someone";
    expect((await get("storage/videos/ten.mov")).status).toBe(404);
  });
});

describe("media-versions/[id]/compat", () => {
  function version(ext: string, bytes: string | Buffer, mediaKind: "image" | "video") {
    const name = `v-${Math.random().toString(36).slice(2)}${ext}`;
    const ref = `creation/usr_1/${name}`;
    media(ref, bytes);
    const row = materializeMediaVersion(fixture.db as Db, {
      ownerUserId: "usr_1",
      dataRef: ref,
      sha256: `hash-${name}`,
      byteLength: bytes.length,
      mediaKind,
      mediaType: mediaKind === "image" ? "image/tiff" : "video/quicktime",
      width: 2,
      height: 2,
      durationMs: null,
      createdAt: 1,
    });
    return { id: row.id, ref, name };
  }
  const vctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const vpost = (id: string) =>
    versionRoute.POST(new Request("http://x", { method: "POST" }), vctx(id));
  const vget = (id: string) => versionRoute.GET(new Request("http://x"), vctx(id));

  it("queues in the private domain (projectId empty, scope projected) for an incompatible version", async () => {
    (fixture.db as Db)
      .insert(creationScopes)
      .values({ id: "scp_1", kind: "private", ownerUserId: "usr_1", projectId: null, createdAt: 1 })
      .run();
    const v = version(".tiff", Buffer.from("II*\0....", "latin1"), "image");
    const response = await vpost(v.id);
    expect(response.status).toBe(202);
    expect(fixture.createOrReuseActive.mock.calls[0]?.[0]).toMatchObject({
      projectId: "",
      scopeId: "scp_1",
      type: "media_compat_preview",
      payload: { kind: "image", sourceRef: v.ref },
    });
  });

  it("still queues for an owner without any scope row, with projectId empty", async () => {
    const v = version(".mov", "x", "video");
    fixture.facts.set(v.name, TEN_BIT_FACTS);
    expect((await vpost(v.id)).status).toBe(202);
    expect(fixture.createOrReuseActive.mock.calls[0]?.[0]).toMatchObject({ projectId: "" });
    expect(fixture.createOrReuseActive.mock.calls[0]?.[0].scopeId).toBeUndefined();
  });

  it("hides versions from other users and answers 401 without a session", async () => {
    const v = version(".tiff", Buffer.from("II*\0....", "latin1"), "image");
    fixture.userId = "someone";
    expect((await vpost(v.id)).status).toBe(404);
    expect((await vget(v.id)).status).toBe(404);
    fixture.userId = null;
    expect((await vpost(v.id)).status).toBe(401);
    fixture.userId = "usr_1";
    expect((await vpost("mav_missing")).status).toBe(404);
  });

  it("serves the copy once generated and reports preview_not_ready before", async () => {
    const v = version(".tiff", Buffer.from("II*\0....", "latin1"), "image");
    const before = await vget(v.id);
    expect([before.status, (await before.json()).error]).toEqual([404, "preview_not_ready"]);
    const source = media(v.ref, Buffer.from("II*\0....", "latin1"));
    const key = compatPreviewCacheKey({
      dataRef: v.ref,
      size: source.size,
      mtimeMs: source.mtimeMs,
    });
    const path = compatPreviewPath(fixture.db as never, key, "image");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "PNGBYTES");
    const after = await vget(v.id);
    expect(after.status).toBe(200);
    expect(after.headers.get("Content-Type")).toBe("image/png");
    expect(await after.text()).toBe("PNGBYTES");
    expect(await (await vpost(v.id)).json()).toEqual({ status: "ready" });
  });
});
