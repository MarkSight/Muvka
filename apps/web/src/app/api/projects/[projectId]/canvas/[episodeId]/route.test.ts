/**
 * 画布布局 GET / PUT（D-1103）：PUT 整体覆盖，但服务端专属键 notes 取当前行的值，
 * 客户端读到的旧快照不能冲掉读取之后新建的备注；项目或分集不可见一律 404。
 */
import { join } from "node:path";
import {
  type MuvkaDb,
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ db: null as unknown, visible: true }));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: fixture.db }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    fixture.visible && projectId === "prj_1" ? { id: projectId } : null,
}));

const { GET, PUT } = await import("./route");
const { createCanvasNote } = await import("@/lib/server/canvasNodes");

const migrations = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const ctx = (episodeId = "ep_1") => ({
  params: Promise.resolve({ projectId: "prj_1", episodeId }),
});

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({ id: "ep_1", projectId: "prj_1", episode: 1, name: "E", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

const put = (layout: unknown, episodeId?: string) =>
  PUT(
    new Request("http://localhost/x", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ layout }),
    }),
    ctx(episodeId),
  );

beforeEach(() => {
  fixture.visible = true;
  fixture.db = makeDb();
});

describe("画布布局路由", () => {
  it("PUT 保留服务端备注：旧快照里的 notes 被当前行的覆盖，其余键整体以请求体为准", async () => {
    const db = fixture.db as MuvkaDb;
    const created = createCanvasNote(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      text: "读取之后才新建的备注",
      position: { x: 1, y: 2 },
    });
    if (!created.ok) throw new Error(created.code);

    // 客户端拿的是新建备注之前的快照：没有 notes，位置也是旧的。
    const response = await put({
      positions: { "as:1": { x: 9, y: 9 } },
      view: { scale: 1 },
      notes: [],
    });
    expect(response.status).toBe(200);

    const row = db.select().from(episodeProductionWorkspaces).get();
    const structured = row?.structured as Record<string, unknown>;
    expect((structured.notes as Array<{ id: string }>).map((note) => note.id)).toEqual([
      created.note.id,
    ]);
    expect(structured.positions).toEqual({ "as:1": { x: 9, y: 9 } });
    expect(structured.view).toEqual({ scale: 1 });
  });

  it("当前行没有 notes 时，请求体里的 notes 被丢弃（客户端不能自己写备注）", async () => {
    expect((await put({ view: 1, notes: [{ id: "nt_forged", text: "x" }] })).status).toBe(200);
    const row = (fixture.db as MuvkaDb).select().from(episodeProductionWorkspaces).get();
    expect(row?.structured).toEqual({ view: 1 });
  });

  it("GET 返回含 notes 的整份布局，从未保存过是空对象", async () => {
    const empty = await GET(new Request("http://localhost/x"), ctx());
    expect(await empty.json()).toEqual({ layout: {} });
    const db = fixture.db as MuvkaDb;
    createCanvasNote(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      text: "hi",
      position: { x: 0, y: 0 },
    });
    const layout = (await (await GET(new Request("http://localhost/x"), ctx())).json()).layout;
    expect(layout.notes).toHaveLength(1);
    expect(
      db
        .select()
        .from(episodeProductionWorkspaces)
        .where(eq(episodeProductionWorkspaces.projectId, "prj_1"))
        .all(),
    ).toHaveLength(1);
  });

  it("项目或分集不可见 404，body 不合法 400", async () => {
    expect((await put({ a: 1 }, "ep_other")).status).toBe(404);
    expect((await GET(new Request("http://localhost/x"), ctx("ep_other"))).status).toBe(404);
    fixture.visible = false;
    expect((await put({ a: 1 })).status).toBe(404);
    fixture.visible = true;
    const bad = await PUT(
      new Request("http://localhost/x", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ layout: "nope" }),
      }),
      ctx(),
    );
    expect(bad.status).toBe(400);
  });
});
