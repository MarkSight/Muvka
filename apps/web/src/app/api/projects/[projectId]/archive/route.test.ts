/**
 * 项目包下载与预览路由（D-1110）：预览计数与超限标志、下载包内清单第一条且含切片库 / 媒体 / 归档块、
 * 他人项目 404。真实 SQLite 与数据根文件，只打桩鉴权守卫（需要请求作用域）。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-archive-route-")));
const dataDir = join(scratch, "data");
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;

const mocks = vi.hoisted(() => ({ requireProject: vi.fn() }));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));

const { agentSessions, assets, createDb, projects, runMigrations, users } = await import(
  "@muvka/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { GET: PREVIEW } = await import("./preview/route");
const { openZipArchive } = await import("@/lib/server/zipArchiveReader");

function write(ref: string, content: string): void {
  const full = join(dataDir, ...ref.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

beforeAll(() => {
  runMigrations(db);
  db.insert(users).values({ id: "usr_1", name: "owner", passwordHash: "hash", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Drama", createdAt: 1, updatedAt: 1 })
    .run();
  write("storage/images/a.png", "png-bytes");
  write("projects/prj_1/chunks/c1.md", "### user\nhello\n");
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "hero",
      generatedImagePath: "storage/images/a.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(agentSessions)
    .values({
      id: "ses_1",
      projectId: "prj_1",
      systemPrompt: "",
      messages: [],
      chunks: [{ path: "projects/prj_1/chunks/c1.md", topics: "t", createdAt: 1 }],
      model: "",
      title: "t",
      deletedAt: 0,
      lastMessageAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProject.mockResolvedValue({ id: "prj_1" });
});

const ctx = { params: Promise.resolve({ projectId: "prj_1" }) };
const req = () => new Request("http://localhost/api/projects/prj_1/archive");

describe("GET /archive/preview", () => {
  it("counts tables, media and chunks and reports the limit flag", async () => {
    const res = await PREVIEW(req(), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tables.assets).toBe(1);
    expect(body.media).toEqual({ count: 1, bytes: 9, missing: 0 });
    expect(body.chunks).toBe(1);
    expect(body.limits).toEqual({ maxBytes: 8 * 1024 * 1024 * 1024, maxEntries: 20000 });
    expect(body.overLimit).toBe(false);
  });

  it("returns 404 for a project the caller cannot see", async () => {
    mocks.requireProject.mockResolvedValue(null);
    expect((await PREVIEW(req(), ctx)).status).toBe(404);
  });
});

describe("GET /archive", () => {
  it("streams manifest first, then project.db, media and chunks", async () => {
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toMatch(/Drama-\d{8}\.muvka\.zip/);
    expect(res.headers.get("X-Archive-Entry-Count")).toBe("4");
    expect(res.headers.get("X-Archive-Missing")).toBe("0");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const reader = await openZipArchive(
      { kind: "bytes", bytes },
      {
        maxEntries: 100,
        maxTotalUncompressedBytes: 1 << 24,
        maxEntryUncompressedBytes: 1 << 24,
        maxCompressionRatio: 50,
      },
    );
    try {
      expect(reader.entries().map((entry) => entry.name)).toEqual([
        "manifest.json",
        "project.db",
        "media/1-a.png",
        "chunks/1-c1.md",
      ]);
      expect((await reader.readEntry("media/1-a.png")).toString()).toBe("png-bytes");
    } finally {
      await reader.close();
    }
  });

  it("returns 404 for a project the caller cannot see", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
