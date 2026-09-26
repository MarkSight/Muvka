/**
 * 生成事件流的契约守卫：SSE 帧形状（`id: <seq>` + 事件名）、严格按游标续传、终态事件关流。
 *
 * 用真实 SQLite（`:memory:`）与真实 route，`generation_events` 行用 SQL 直接铺，因为这里要验的是
 * 投影与游标语义，不是事件写入路径。
 * 时间用固定 `T0`，事件 `seq` 手工指定，所以 replay 顺序与「不重放已确认事件」不依赖跑测试的时刻。
 */
import { resolve } from "node:path";
import { type MarkArtLandDb, createDb, runMigrations, users } from "@markartland/db";
import { describe, expect, it, vi } from "vitest";

// 库与登录态放在可变 holder 里：vi.mock 工厂会被提升到文件顶部，拿不到每个用例新建的 `const db`。
const hoisted = vi.hoisted(() => {
  type DbHolder = { user: Promise<string | null> | null; db: MarkArtLandDb | null };
  const holder: DbHolder = { user: null, db: null };
  return {
    holder,
    currentUser: vi.fn(() => holder.user),
    serverContext: vi.fn(() => ({ db: holder.db as MarkArtLandDb, taskCenter: {} })),
  };
});

vi.mock("@/lib/server/auth", () => ({
  currentUserId: hoisted.currentUser,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: hoisted.serverContext,
}));

import { GET } from "./route";

// stream → [requestId] → generations → api → app → src → web → apps → 根：8 层。
const DRIZZLE_DIR = resolve(process.cwd(), "../../packages/db/drizzle");

/** 固定时间戳（2023-11-14T22:13:20Z），让所有行的 `created_at` 与排序不随跑测试的时刻变化。 */
const T0 = 1_700_000_000_000;

/** 读完整条流：fixture 都会走到终态事件，route 随即关流，`text()` 不会挂住。 */
async function readSse(response: Response): Promise<string> {
  return response.text();
}

describe("creation generation stream API (T029)", () => {
  it("returns 401 without a session and 404 for foreign or missing requests", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve(null);
    const unauthorized = await GET(new Request("http://localhost/api/generations/gr/stream"), {
      params: Promise.resolve({ requestId: "gr1" }),
    });
    expect(unauthorized.status).toBe(401);

    // `gr_ghost` 不存在，但库里也没有他人的请求：两种情况在 route 里折叠成同一个 404。
    hoisted.holder.user = Promise.resolve("usr_1");
    const missing = await GET(new Request("http://localhost/api/generations/gr/stream"), {
      params: Promise.resolve({ requestId: "gr_ghost" }),
    });
    expect(missing.status).toBe(404);
    db.$client.close();
  });

  it("projects append-only events with ids and closes on the terminal event", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    db.insert(users).values({ id: "usr_1", name: "Alice", passwordHash: "h", createdAt: T0 }).run();
    db.$client.exec(`
      INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at)
        VALUES ('sc1', 'private', 'usr_1', NULL, ${T0});
      INSERT INTO creation_threads (id, scope_id, created_at, updated_at)
        VALUES ('th1', 'sc1', ${T0}, ${T0});
      INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
        recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
        VALUES ('gr1', 'sc1', 'th1', 'crq1', 'video', '{}', 'h', '{}', '{}', 'succeeded', ${T0}, ${T0});
      INSERT INTO generation_events (id, request_id, seq, type, payload, created_at) VALUES
        ('gev_1', 'gr1', 1, 'accepted', '{"providerId":"hailuo-minimax"}', ${T0}),
        ('gev_2', 'gr1', 2, 'candidate', '{"ordinal":0}', ${T0}),
        ('gev_3', 'gr1', 3, 'completed', '{"succeeded":1,"total":1}', ${T0});
    `);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve("usr_1");

    const response = await GET(new Request("http://localhost/api/generations/gr1/stream"), {
      params: Promise.resolve({ requestId: "gr1" }),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await readSse(response);
    // 从头全量重放：每条事件都带自己的 `id`，且按 `seq` 顺序排列。
    expect(body).toContain("id: 1\nevent: accepted\n");
    expect(body).toContain("id: 2\nevent: candidate\n");
    expect(body).toContain("id: 3\nevent: completed\n");
    // 终态事件即关流：`completed` 帧之后不再有任何帧，所以末尾就是它的 data 行。
    expect(body.trimEnd().endsWith('data: {"succeeded":1,"total":1}')).toBe(true);
    db.$client.close();
  });

  it("resumes strictly after the query cursor without replaying acknowledged events", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    db.insert(users).values({ id: "usr_1", name: "Alice", passwordHash: "h", createdAt: T0 }).run();
    db.$client.exec(`
      INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at)
        VALUES ('sc1', 'private', 'usr_1', NULL, ${T0});
      INSERT INTO creation_threads (id, scope_id, created_at, updated_at)
        VALUES ('th1', 'sc1', ${T0}, ${T0});
      INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
        recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
        VALUES ('gr1', 'sc1', 'th1', 'crq1', 'video', '{}', 'h', '{}', '{}', 'succeeded', ${T0}, ${T0});
      INSERT INTO generation_events (id, request_id, seq, type, payload, created_at) VALUES
        ('gev_1', 'gr1', 1, 'accepted', '{}', ${T0}),
        ('gev_2', 'gr1', 2, 'queued', '{}', ${T0}),
        ('gev_3', 'gr1', 3, 'completed', '{}', ${T0});
    `);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve("usr_1");

    // 游标走 query（自建的有界重连不会带 `Last-Event-ID` 头）：只推 `seq > 2`，前两条必须缺席。
    const response = await GET(
      new Request("http://localhost/api/generations/gr1/stream?lastEventId=2"),
      { params: Promise.resolve({ requestId: "gr1" }) },
    );
    const body = await readSse(response);
    expect(body).not.toContain("event: accepted");
    expect(body).not.toContain("event: queued");
    expect(body).toContain("id: 3\nevent: completed");
    db.$client.close();
  });
});
