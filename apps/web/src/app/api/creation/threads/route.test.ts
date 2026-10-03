import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/creation/threads` 与 `/api/creation/threads/[threadId]` 的路由级契约测试
 * （任务 T-E05-F01-026，设计来源 D-004/D-005/D-022）。
 *
 * 真实 SQLite（`:memory:`）+ 真实 command + 真实 route；只打桩 cookie 会话，因为 `next/headers` 的
 * `cookies()` 在 vitest 下没有请求作用域（与 `projects/[projectId]/tracks/archive/route.test.ts`
 * 同一套夹具）。`requireProject` 保持真实实现，项目分支的授权判定才会落到真实项目行上。
 * fixture：两个用户与两个项目（`prj_1` 属 usr_1、`prj_2` 属 usr_2）在模块加载时插入一次，
 * `beforeEach` 只清线程与作用域。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, creationScopes, creationThreads, projects, settings, users } =
  await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST, GET } = await import("./route");
const { GET: GET_DETAIL, PATCH, DELETE } = await import("./[threadId]/route");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: 2, updatedAt: 2 },
  ])
  .run();

const COLLECTION_URL = "http://localhost/api/creation/threads";

function post(body: unknown) {
  return POST(
    new Request(COLLECTION_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function list(query = "") {
  return GET(new Request(`${COLLECTION_URL}${query}`));
}

function getDetail(threadId: string) {
  return GET_DETAIL(new Request(`${COLLECTION_URL}/${threadId}`), {
    params: Promise.resolve({ threadId }),
  });
}

function patch(threadId: string, body: unknown) {
  return PATCH(
    new Request(`${COLLECTION_URL}/${threadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ threadId }) },
  );
}

function remove(threadId: string) {
  return DELETE(new Request(`${COLLECTION_URL}/${threadId}`, { method: "DELETE" }), {
    params: Promise.resolve({ threadId }),
  });
}

/** 建线程并返回 id；状态码不是 200 直接断言失败，避免后续用例在空 id 上误判。 */
async function createThread(body: Record<string, unknown>): Promise<string> {
  const response = await post(body);
  expect(response.status).toBe(200);
  const { thread } = (await response.json()) as { thread: { id: string } };
  return thread.id;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  db.delete(creationThreads).run();
  db.delete(creationScopes).run();
  db.delete(settings).run();
});

describe("POST /api/creation/threads", () => {
  // 复盘：docs/fixlog/2026-09-30-audit-auth-thread-idempotency.md
  it("regression: 同一意图的并发首建和回包丢失重试只产生一条会话（2026-09-30）", async () => {
    const body = { scope: { kind: "private" }, requestId: "same-intent", title: "我的创作" };
    const responses = await Promise.all([post(body), post(body)]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const returned = await Promise.all(responses.map((response) => response.json()));
    expect(returned[0].thread.id).toBe(returned[1].thread.id);
    expect(await createThread(body)).toBe(returned[0].thread.id);
    expect(db.select().from(creationThreads).all()).toHaveLength(1);
  });

  it("regression: 不同创建内容不能复用请求键，删除后重放不新建（2026-09-30）", async () => {
    const body = { scope: { kind: "project", projectId: "prj_1" }, requestId: "bound-intent" };
    const id = await createThread(body);
    const conflict = await post({ ...body, title: "不同标题" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "version_conflict" });
    await remove(id);
    expect((await post(body)).status).toBe(404);
    expect(db.select().from(creationThreads).all()).toHaveLength(1);
  });

  it("同一请求键按认证用户隔离，客户端不能指定线程身份", async () => {
    const body = { scope: { kind: "private" }, requestId: "shared-string" };
    const own = await createThread(body);
    mocks.currentUserId.mockResolvedValue("usr_2");
    const other = await createThread(body);
    expect(other).not.toBe(own);
    expect(await createThread(body)).toBe(other);
    expect((await post({ ...body, threadId: own })).status).toBe(400);
    expect(db.select().from(creationThreads).all()).toHaveLength(2);
  });

  it("空白或过长请求键作为输入错误拒绝", async () => {
    for (const requestId of ["", "  ", "x".repeat(129)])
      expect((await post({ scope: { kind: "private" }, requestId })).status).toBe(400);
    expect(db.select().from(creationThreads).all()).toHaveLength(0);
  });
  it("creates a private thread and reuses the single private scope (D-022)", async () => {
    const first = await post({ scope: { kind: "private" } });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { thread: Record<string, unknown> };
    expect(firstBody.thread).toMatchObject({
      scopeKind: "private",
      projectId: null,
      title: "",
      titleSource: "auto",
      favorite: false,
      deletedAt: 0,
      forkedFromThreadId: null,
    });

    const second = await post({ scope: { kind: "private" }, title: "第二次" });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      thread: { id: string; scopeId: string; titleSource: string; title: string };
    };
    expect(secondBody.thread.scopeId).toBe(firstBody.thread.scopeId);
    expect(secondBody.thread.id).not.toBe(firstBody.thread.id);
    expect(secondBody.thread.title).toBe("第二次");
    expect(secondBody.thread.titleSource).toBe("user");
  });

  it("creates a project thread after the requireProject ownership check", async () => {
    const response = await post({ scope: { kind: "project", projectId: "prj_1" } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { thread: Record<string, unknown> };
    expect(body.thread).toMatchObject({
      scopeKind: "project",
      projectId: "prj_1",
      titleSource: "auto",
    });
  });

  it("reads foreign and missing projects as not found (统一 404)", async () => {
    const foreign = await post({ scope: { kind: "project", projectId: "prj_2" } });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
    const missing = await post({ scope: { kind: "project", projectId: "prj_missing" } });
    expect(missing.status).toBe(404);
  });

  it("rejects missing or mistyped bodies with invalid_input", async () => {
    const empty = await post({});
    expect(empty.status).toBe(400);
    // D-015：body 解析失败带标准 fields DTO，指名缺失或类型错的字段（这里是缺 `scope`）。
    expectInvalidInputDto(await empty.json(), ["scope"]);
    const badKind = await post({ scope: { kind: "studio" } });
    expect(badKind.status).toBe(400);
    const badTitle = await post({ scope: { kind: "private" }, title: 42 });
    expect(badTitle.status).toBe(400);
  });

  it("rejects forged ownership fields instead of trusting them", async () => {
    for (const body of [
      { scope: { kind: "private" }, userId: "usr_2" },
      { scope: { kind: "private" }, scopeId: "scs_forge" },
      { scope: { kind: "private" }, projectId: "prj_2" },
      // 私有作用域不得夹带项目绑定（D-022）。
      { scope: { kind: "private", projectId: "prj_2" } },
      { scope: { kind: "project", projectId: "prj_1", ownerUserId: "usr_2" } },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      // D-015：strict body 把每个伪造键都写进 fields DTO。
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }
  });
});

describe("GET /api/creation/threads", () => {
  it("lists private threads with stable keyset pagination", async () => {
    const created = [
      await createThread({ scope: { kind: "private" } }),
      await createThread({ scope: { kind: "private" } }),
      await createThread({ scope: { kind: "private" } }),
    ];
    const all = await list();
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as { items: { id: string }[]; nextCursor: string | null };
    // 三次创建落在同一毫秒，排序键退化为 id 降序，所以期望值就是把本地 id 倒序排一遍。
    expect(allBody.items.map((item) => item.id)).toEqual([...created].sort().reverse());
    expect(allBody.nextCursor).toBeNull();

    const page1 = await list("?limit=2");
    const page1Body = (await page1.json()) as {
      items: { id: string }[];
      nextCursor: string | null;
    };
    expect(page1Body.items.map((item) => item.id)).toEqual(
      allBody.items.slice(0, 2).map((item) => item.id),
    );
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await list(`?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`);
    const page2Body = (await page2.json()) as {
      items: { id: string }[];
      nextCursor: string | null;
    };
    expect(page2Body.items.map((item) => item.id)).toEqual([allBody.items[2]!.id]);
    expect(page2Body.nextCursor).toBeNull();
  });

  it("rejects limits outside 1-50 and malformed cursors", async () => {
    // 必须先有私有作用域：没有作用域时命令层直接短路成空页，游标根本走不到解码那一步。
    await createThread({ scope: { kind: "private" } });
    for (const query of ["?limit=0", "?limit=51", "?limit=abc", "?limit=-1", "?limit=2.5"]) {
      expect((await list(query)).status).toBe(400);
    }
    const badCursor = await list("?cursor=not-a-cursor");
    expect(badCursor.status).toBe(400);
    expect(await badCursor.json()).toMatchObject({ error: "invalid_input" });
  });

  it("searches titles case-insensitively", async () => {
    await createThread({ scope: { kind: "private" }, title: "城市夜景航拍" });
    await createThread({ scope: { kind: "private" }, title: "Watercolor Sketch" });
    // 中文子串与拉丁字母各自命中一条，后者走 `lower()` 比较所以大小写不敏感。
    const hits = await list("?query=夜景");
    const hitsBody = (await hits.json()) as { items: { title: string }[] };
    expect(hitsBody.items.map((item) => item.title)).toEqual(["城市夜景航拍"]);
    const latin = await list("?query=watercolor");
    const latinBody = (await latin.json()) as { items: { title: string }[] };
    expect(latinBody.items.map((item) => item.title)).toEqual(["Watercolor Sketch"]);
  });

  it("keeps soft-deleted threads hidden unless deleted=true (D-005)", async () => {
    const kept = await createThread({ scope: { kind: "private" } });
    const removed = await createThread({ scope: { kind: "private" } });
    expect((await remove(removed)).status).toBe(200);

    const visible = (await (await list()).json()) as { items: { id: string }[] };
    expect(visible.items.map((item) => item.id)).toEqual([kept]);

    const including = (await (await list("?deleted=true")).json()) as {
      items: { id: string }[];
    };
    expect(including.items.map((item) => item.id).sort()).toEqual([kept, removed].sort());
  });
});

describe("GET /api/creation/threads/[threadId]", () => {
  it("reads the owner's thread and hides foreign or missing ones", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });

    const own = await getDetail(threadId);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { thread: { id: string } }).thread.id).toBe(threadId);

    const missing = await getDetail("thr_missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });

    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreign = await getDetail(threadId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
  });
});

describe("PATCH /api/creation/threads/[threadId]", () => {
  it("renames with titleSource=user and never lets auto titling undo it (D-005)", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });

    const renamed = await patch(threadId, { title: "我的重命名" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()) as { thread: Record<string, unknown> }).toMatchObject({
      thread: { title: "我的重命名", titleSource: "user" },
    });

    const favorited = await patch(threadId, { favorite: true });
    expect(favorited.status).toBe(200);
    expect((await favorited.json()) as { thread: Record<string, unknown> }).toMatchObject({
      thread: { favorite: true, title: "我的重命名", titleSource: "user" },
    });
  });

  it("archive=true soft-hides and archive=false restores (D-005)", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });

    const archived = await patch(threadId, { archive: true });
    expect(archived.status).toBe(200);
    const archivedBody = (await archived.json()) as { thread: { deletedAt: number } };
    expect(archivedBody.thread.deletedAt).toBeGreaterThan(0);
    expect(((await (await list()).json()) as { items: unknown[] }).items).toEqual([]);

    const restored = await patch(threadId, { archive: false });
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as { thread: { deletedAt: number } }).thread.deletedAt).toBe(0);
    expect(((await (await list()).json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("rejects scope/project/user fields and cross-user or missing threads", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });
    for (const body of [
      { title: "x", projectId: "prj_1" },
      { title: "x", scopeId: "scs_forge" },
      { title: "x", userId: "usr_1" },
    ]) {
      const response = await patch(threadId, body);
      expect(response.status).toBe(400);
      // D-015：伪造键出现在标准 fields DTO 里。
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }

    const missing = await patch("thr_missing", { title: "x" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });

    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreign = await patch(threadId, { title: "x" });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
  });
});

describe("DELETE /api/creation/threads/[threadId]", () => {
  it("soft-deletes idempotently while deleted threads stay listed under deleted=true", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });

    const first = await remove(threadId);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ deleted: true });

    const second = await remove(threadId);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ deleted: true });

    const including = (await (await list("?deleted=true")).json()) as {
      items: { id: string; deletedAt: number }[];
    };
    expect(including.items).toHaveLength(1);
    expect(including.items[0]!.deletedAt).toBeGreaterThan(0);
  });

  it("reads cross-user and missing threads as not found", async () => {
    const threadId = await createThread({ scope: { kind: "private" } });

    const missing = await remove("thr_missing");
    expect(missing.status).toBe(404);

    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreign = await remove(threadId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });

    // 这次越权探测不得留下任何删除痕迹：换回本人后线程仍在列表里。
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect(((await (await list()).json()) as { items: unknown[] }).items).toHaveLength(1);
  });
});

describe("unauthorized access", () => {
  it("returns 401 on every verb without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await post({ scope: { kind: "private" } })).status).toBe(401);
    expect((await list()).status).toBe(401);
    expect((await getDetail("thr_x")).status).toBe(401);
    expect((await patch("thr_x", { title: "x" })).status).toBe(401);
    expect((await remove("thr_x")).status).toBe(401);
  });
});
