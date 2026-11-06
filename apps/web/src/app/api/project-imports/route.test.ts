/**
 * 项目包分块上传（D-1111）：每块低于写请求上限、断点续传、块长度不符拒绝、commit 要求全部块到齐、他人上传 404。
 *
 * Data Root 只建在 `CALLIOPE_TEMP_ROOT` 或 R: 下；鉴权用可切换用户的 mock，其余走真实文件系统。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  userId: "usr_a" as string | null,
  freeBytes: Number.MAX_SAFE_INTEGER,
}));

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));
const shared = await vi.hoisted(async () => {
  const { createDb, runMigrations, users } = await import("@muvka/db");
  const { TaskCenter } = await import("@muvka/tasks");
  const db = createDb(":memory:");
  runMigrations(db);
  db.insert(users).values({ id: "usr_a", name: "a", passwordHash: "h", createdAt: 1 }).run();
  return { db, taskCenter: new TaskCenter(db, { pollMs: 100000 }) };
});
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: shared.db, taskCenter: shared.taskCenter }),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statfsSync: (...args: Parameters<typeof fs.statfsSync>) => {
      const real = fs.statfsSync(...args);
      return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
        bavail: fixture.freeBytes,
        bsize: 1,
      });
    },
  };
});

const isolated = await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const previous = process.env.MUVKA_DATA_DIR;
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/project-imports-test";
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "root-"));
  process.env.MUVKA_DATA_DIR = root;
  return { previous, root };
});

const { rmSync } = await import("node:fs");
const { API_MUTATION_MAX_BYTES } = await import("@/lib/server/requestSecurity");
const uploads = await import("@/lib/server/projectArchive/uploads");
const create = await import("./route");
const single = await import("./[uploadId]/route");
const chunks = await import("./[uploadId]/chunks/route");
const commit = await import("./[uploadId]/commit/route");

const CHUNK = uploads.PROJECT_ARCHIVE_UPLOAD_CHUNK_BYTES;
/** 两块：一整块加 5 字节的末块。 */
const TOTAL = CHUNK + 5;

afterAll(() => {
  if (isolated.previous === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = isolated.previous;
  rmSync(isolated.root, { recursive: true, force: true });
});

beforeEach(() => {
  fixture.userId = "usr_a";
  fixture.freeBytes = Number.MAX_SAFE_INTEGER;
});

const params = (uploadId: string) => ({ params: Promise.resolve({ uploadId }) });

function jsonRequest(url: string, body: unknown) {
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function startUpload(byteLength = TOTAL) {
  const response = await create.POST(
    jsonRequest("/api/project-imports", { fileName: "pkg.zip", byteLength }),
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { uploadId: string; chunkBytes: number; chunkCount: number };
}

function chunkRequest(uploadId: string, index: number, bytes: Uint8Array) {
  const form = new FormData();
  form.set("index", String(index));
  form.set("chunk", new File([bytes as BlobPart], "chunk.bin"));
  return new Request(`http://localhost/api/project-imports/${uploadId}/chunks`, {
    method: "POST",
    body: form,
  });
}

const firstChunk = () => new Uint8Array(CHUNK).fill(7);
const lastChunk = () => new Uint8Array([1, 2, 3, 4, 5]);

describe("项目包分块上传", () => {
  it("每块加 multipart 开销仍低于写请求体上限", () => {
    expect(CHUNK + 1024 * 1024).toBeLessThan(API_MUTATION_MAX_BYTES);
  });

  it("建上传返回分块规格；未登录 401，非法体 400，超限 413，磁盘不足 507", async () => {
    const started = await startUpload();
    expect(started).toMatchObject({ chunkBytes: CHUNK, chunkCount: 2 });
    expect(started.uploadId).toMatch(/^upl_/);

    fixture.userId = null;
    expect(
      (await create.POST(jsonRequest("/api/project-imports", { fileName: "a", byteLength: 1 })))
        .status,
    ).toBe(401);
    fixture.userId = "usr_a";
    expect(
      (await create.POST(jsonRequest("/api/project-imports", { fileName: "", byteLength: 1 })))
        .status,
    ).toBe(400);
    expect(
      (await create.POST(jsonRequest("/api/project-imports", { fileName: "a", byteLength: 0 })))
        .status,
    ).toBe(400);

    const tooLarge = await create.POST(
      jsonRequest("/api/project-imports", {
        fileName: "huge.zip",
        byteLength: uploads.PROJECT_ARCHIVE_MAX_BYTES + 1,
      }),
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: "archive_too_large" });

    fixture.freeBytes = TOTAL * 2 + 1024 ** 3 - 1;
    const noSpace = await create.POST(
      jsonRequest("/api/project-imports", { fileName: "pkg.zip", byteLength: TOTAL }),
    );
    expect(noSpace.status).toBe(507);
    expect(await noSpace.json()).toEqual({ error: "archive_disk_space" });
    fixture.freeBytes = TOTAL * 2 + 1024 ** 3;
    expect(
      (
        await create.POST(
          jsonRequest("/api/project-imports", { fileName: "pkg.zip", byteLength: TOTAL }),
        )
      ).status,
    ).toBe(201);
  });

  it("按序号写入暂存、断点续传只补缺的块，重复上传幂等", async () => {
    const { uploadId } = await startUpload();
    const second = await chunks.POST(chunkRequest(uploadId, 1, lastChunk()), params(uploadId));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ received: [1] });

    // 断点续传：新会话先问已收到哪些块。
    const status = await single.GET(new Request("http://localhost/x"), params(uploadId));
    expect(await status.json()).toEqual({ received: [1], byteLength: TOTAL });

    const first = await chunks.POST(chunkRequest(uploadId, 0, firstChunk()), params(uploadId));
    expect(await first.json()).toEqual({ received: [0, 1] });
    const again = await chunks.POST(chunkRequest(uploadId, 1, lastChunk()), params(uploadId));
    expect(await again.json()).toEqual({ received: [0, 1] });

    const part = join(isolated.root, "imports", uploadId, "archive.part");
    expect(statSync(part).size).toBe(TOTAL);
    const bytes = readFileSync(part);
    expect(bytes[0]).toBe(7);
    expect([...bytes.subarray(CHUNK)]).toEqual([1, 2, 3, 4, 5]);
  });

  it("块长度不符、序号越界、缺字段都拒绝且不记已收", async () => {
    const { uploadId } = await startUpload();
    const short = await chunks.POST(
      chunkRequest(uploadId, 0, new Uint8Array(10)),
      params(uploadId),
    );
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "chunk_length_mismatch" });
    const longLast = await chunks.POST(
      chunkRequest(uploadId, 1, new Uint8Array(6)),
      params(uploadId),
    );
    expect(longLast.status).toBe(400);
    expect(
      (await chunks.POST(chunkRequest(uploadId, 2, lastChunk()), params(uploadId))).status,
    ).toBe(400);
    expect(
      (await chunks.POST(chunkRequest(uploadId, -1, lastChunk()), params(uploadId))).status,
    ).toBe(400);
    const noChunk = new FormData();
    noChunk.set("index", "0");
    expect(
      (
        await chunks.POST(
          new Request("http://localhost/x", { method: "POST", body: noChunk }),
          params(uploadId),
        )
      ).status,
    ).toBe(400);
    const status = await single.GET(new Request("http://localhost/x"), params(uploadId));
    expect((await status.json()).received).toEqual([]);
  });

  it("commit 要求全部块到齐；到齐后过完整性闸门", async () => {
    const { uploadId } = await startUpload();
    await chunks.POST(chunkRequest(uploadId, 0, firstChunk()), params(uploadId));
    const early = await commit.POST(jsonRequest("/x", {}), params(uploadId));
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: "upload_incomplete" });

    await chunks.POST(chunkRequest(uploadId, 1, lastChunk()), params(uploadId));
    const done = await commit.POST(jsonRequest("/x", {}), params(uploadId));
    expect(done.status).toBe(202);
    const body = (await done.json()) as { projectId: string; taskId: string };
    // 暂存改名到 imports/<projectId>/archive.zip，上传暂存目录删除，项目壳 importing 且名称取自文件名。
    const archive = join(isolated.root, "imports", body.projectId, "archive.zip");
    expect(statSync(archive).size).toBe(TOTAL);
    expect(existsSync(join(isolated.root, "imports", uploadId))).toBe(false);
    const { eq, projects, tasks } = await import("@muvka/db");
    expect(
      shared.db.select().from(projects).where(eq(projects.id, body.projectId)).get(),
    ).toMatchObject({ userId: "usr_a", name: "pkg", importState: "importing" });
    const task = shared.db.select().from(tasks).where(eq(tasks.id, body.taskId)).get();
    expect(task).toMatchObject({ type: "project_archive_import", projectId: body.projectId });
    expect(task?.payload).toEqual({
      ownerUserId: "usr_a",
      source: { kind: "archive", stagedPath: `imports/${body.projectId}/archive.zip` },
    });
  });

  it("入队失败：项目壳标 failed 并返回错误码", async () => {
    const { uploadId } = await startUpload();
    await chunks.POST(chunkRequest(uploadId, 0, firstChunk()), params(uploadId));
    await chunks.POST(chunkRequest(uploadId, 1, lastChunk()), params(uploadId));
    const spy = vi.spyOn(shared.taskCenter, "create").mockImplementationOnce(() => {
      throw new Error("queue_down");
    });
    const { projects } = await import("@muvka/db");
    const before = shared.db.select().from(projects).all().length;
    const response = await commit.POST(jsonRequest("/x", {}), params(uploadId));
    spy.mockRestore();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "import_enqueue_failed" });
    const rows = shared.db.select().from(projects).all();
    expect(rows).toHaveLength(before + 1);
    expect(rows.filter((row) => row.importState === "failed")).toHaveLength(1);
  });

  it("他人的上传在状态、块、提交、删除上都是 404，且不影响本人", async () => {
    const { uploadId } = await startUpload();
    fixture.userId = "usr_b";
    expect((await single.GET(new Request("http://localhost/x"), params(uploadId))).status).toBe(
      404,
    );
    expect(
      (await chunks.POST(chunkRequest(uploadId, 1, lastChunk()), params(uploadId))).status,
    ).toBe(404);
    expect((await commit.POST(jsonRequest("/x", {}), params(uploadId))).status).toBe(404);
    expect(
      (
        await single.DELETE(
          new Request("http://localhost/x", { method: "DELETE" }),
          params(uploadId),
        )
      ).status,
    ).toBe(404);
    fixture.userId = "usr_a";
    expect((await single.GET(new Request("http://localhost/x"), params(uploadId))).status).toBe(
      200,
    );
    expect((await single.GET(new Request("http://localhost/x"), params("../../etc"))).status).toBe(
      404,
    );
  });

  it("DELETE 删暂存目录，随后查询 404", async () => {
    const { uploadId } = await startUpload();
    const removed = await single.DELETE(
      new Request("http://localhost/x", { method: "DELETE" }),
      params(uploadId),
    );
    expect(removed.status).toBe(204);
    expect(existsSync(join(isolated.root, "imports", uploadId))).toBe(false);
    expect((await single.GET(new Request("http://localhost/x"), params(uploadId))).status).toBe(
      404,
    );
  });
});

describe("上传暂存模块", () => {
  it("建上传时清掉本人超过 24 h 未完成的上传，别人的不动", () => {
    const old = uploads.createUpload({
      userId: "usr_a",
      fileName: "old.zip",
      byteLength: 10,
      now: 1_000,
    });
    const others = uploads.createUpload({
      userId: "usr_b",
      fileName: "b.zip",
      byteLength: 10,
      now: 1_000,
    });
    if (!old.ok || !others.ok) throw new Error("fixture");
    const day = 24 * 60 * 60 * 1000;
    const fresh = uploads.createUpload({
      userId: "usr_a",
      fileName: "new.zip",
      byteLength: 10,
      now: 1_000 + day + 1,
    });
    expect(fresh.ok).toBe(true);
    expect(existsSync(join(isolated.root, "imports", old.value.uploadId))).toBe(false);
    expect(existsSync(join(isolated.root, "imports", others.value.uploadId))).toBe(true);
  });

  it("finalizeUpload 把完整暂存改名为 imports/<projectId>/archive.zip 并删暂存目录；不完整不动", () => {
    const started = uploads.createUpload({ userId: "usr_a", fileName: "pkg.zip", byteLength: 4 });
    if (!started.ok) throw new Error("fixture");
    const { uploadId } = started.value;
    expect(uploads.finalizeUpload({ userId: "usr_a", uploadId, projectId: "prj_new" })).toEqual({
      ok: false,
      code: "upload_incomplete",
    });
    uploads.receiveUploadChunk({
      userId: "usr_a",
      uploadId,
      index: 0,
      bytes: new Uint8Array([9, 8, 7, 6]),
    });
    const finalized = uploads.finalizeUpload({ userId: "usr_a", uploadId, projectId: "prj_new" });
    if (!finalized.ok) throw new Error(finalized.code);
    expect(finalized.value).toMatchObject({ fileName: "pkg.zip", byteLength: 4 });
    expect([...readFileSync(finalized.value.archivePath)]).toEqual([9, 8, 7, 6]);
    expect(existsSync(join(isolated.root, "imports", uploadId))).toBe(false);
  });
});
