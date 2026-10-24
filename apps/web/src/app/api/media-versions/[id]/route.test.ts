import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/media-versions/[id]` GET 的响应头契约测试（活动内容隔离）。
 *
 * 真实 SQLite（`:memory:`）+ 真实路由 + Data Root 下的真实文件；只打桩 cookie 会话（与
 * `creation/assets/route.test.ts` 同一套夹具）。覆盖点：SVG 一律按活动内容处理——
 * `application/octet-stream` + `Content-Disposition: attachment` + sandbox/nosniff 隔离头，
 * 与 `projects/[projectId]/media` 同一口径；其余类型照常给扩展名 MIME 且不带隔离头；
 * 206 的部分内容响应同样要带隔离头。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, users } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { materializeMediaVersion } = await import("@/lib/server/dataObjects/mediaVersionCommands");

runMigrations(db);
db.insert(users)
  .values({ id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 })
  .run();

let dataDir = "";

/** 每个用例一个独立 Data Root：允许根按请求实时计算，环境变量要在请求前设好。 */
beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // macOS 上 tmpdir() 呈 /var/... 而路由的允许根取 realpath（/private/var/...），未解析的
  // Data Root 会让遏制判定误 403；创建时统一解析成同一形态。
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "media-versions-")));
  process.env.MUVKA_DATA_DIR = dataDir;
});

afterEach(() => {
  delete process.env.MUVKA_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * 在 Data Root 下落一个真实文件并物化对应的媒体版本行，返回版本 id。
 * `ext` 决定文件名后缀与 dataRef；路由的 Content-Type 按扩展名解析。
 */
function seedVersion(ext: ".svg" | ".png", bytes: string): string {
  mkdirSync(join(dataDir, "creation", "usr_1"), { recursive: true });
  const name = `pic-${ext === ".svg" ? "a" : "b"}${ext}`;
  const full = join(dataDir, "creation", "usr_1", name);
  writeFileSync(full, bytes, "utf8");
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: `creation/usr_1/${name}`,
    sha256: `hash-${name}`,
    byteLength: bytes.length,
    mediaKind: "image",
    mediaType: ext === ".svg" ? "image/svg+xml" : "image/png",
    width: 32,
    height: 32,
    durationMs: null,
    createdAt: 1_700_000_000_000,
  });
  return version.id;
}

function fetchVersion(id: string, headers?: Record<string, string>) {
  return GET(new Request(`http://localhost/api/media-versions/${id}`, { headers }), {
    params: Promise.resolve({ id }),
  });
}

describe("GET /api/media-versions/[id] response headers", () => {
  it("serves SVG as an attachment with sandbox isolation headers, never inline image/svg+xml", async () => {
    const id = seedVersion(".svg", `<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>`);

    const response = await fetchVersion(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Disposition")).toContain("attachment;");
    expect(response.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("keeps the extension MIME and omits isolation headers for non-active content", async () => {
    const id = seedVersion(".png", "not-really-a-png-but-bytes-are-what-count");

    const response = await fetchVersion(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    expect(response.headers.get("X-Content-Type-Options")).toBeNull();
  });

  it("carries the isolation headers on 206 partial responses for SVG too", async () => {
    const bytes = `<svg xmlns="http://www.w3.org/2000/svg"></svg>`;
    const id = seedVersion(".svg", bytes);

    const response = await fetchVersion(id, { range: `bytes=0-${bytes.length - 2}` });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Disposition")).toContain("attachment;");
    expect(response.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
