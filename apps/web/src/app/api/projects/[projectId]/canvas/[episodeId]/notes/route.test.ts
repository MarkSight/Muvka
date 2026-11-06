/**
 * 画布备注路由（D-1103）：新建 201，文本长度校验 400，满 500 条 409，他人项目 / 集 / 备注 404；
 * 修改 PATCH 200，删除 DELETE 204。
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
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ db: null as unknown, visible: true }));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: fixture.db }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    fixture.visible && projectId === "prj_1" ? { id: projectId } : null,
}));

const collection = await import("./route");
const item = await import("./[noteId]/route");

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
  "..",
  "packages",
  "db",
  "drizzle",
);
const ctx = (episodeId = "ep_1") => ({
  params: Promise.resolve({ projectId: "prj_1", episodeId }),
});
const itemCtx = (noteId: string, episodeId = "ep_1") => ({
  params: Promise.resolve({ projectId: "prj_1", episodeId, noteId }),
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

const json = (method: string, body: unknown) =>
  new Request("http://localhost/x", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function createNote(text = "第一条", episodeId?: string) {
  return collection.POST(json("POST", { text, position: { x: 3, y: 4 } }), ctx(episodeId));
}

beforeEach(() => {
  fixture.visible = true;
  fixture.db = makeDb();
});

describe("POST notes", () => {
  it("201 返回备注与它的位置", async () => {
    const response = await createNote();
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.note).toMatchObject({ text: "第一条" });
    expect(body.positions).toEqual({ [`nt:${body.note.id}`]: { x: 3, y: 4 } });
  });

  it("文本为空 / 超 4000 字 / 位置缺失 400 invalid_input", async () => {
    for (const body of [
      { text: "", position: { x: 0, y: 0 } },
      { text: "字".repeat(4001), position: { x: 0, y: 0 } },
      { text: "x" },
      { text: "x", position: { x: "a", y: 0 } },
    ]) {
      const response = await collection.POST(json("POST", body), ctx());
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
  });

  it("满 500 条 409 notes_limit_reached；分集不属于项目或项目不可见 404", async () => {
    const seed = Array.from({ length: 500 }, (_, i) => ({
      id: `nt_s${i}`,
      text: "n",
      createdAt: 1,
      updatedAt: 1,
    }));
    (fixture.db as MuvkaDb)
      .insert(episodeProductionWorkspaces)
      .values({
        id: "epw_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        kind: "infinite_canvas",
        content: "",
        structured: { notes: seed },
        updatedAt: 1,
      })
      .run();
    const full = await createNote();
    expect(full.status).toBe(409);
    expect((await full.json()).error).toBe("notes_limit_reached");
    expect((await createNote("x", "ep_other")).status).toBe(404);
    fixture.visible = false;
    expect((await createNote()).status).toBe(404);
  });
});

describe("PATCH / DELETE notes/[noteId]", () => {
  async function created() {
    return (await (await createNote()).json()).note as { id: string };
  }

  it("PATCH 200 改文本；非法文本 400；不存在的备注 404", async () => {
    const note = await created();
    const ok = await item.PATCH(json("PATCH", { text: "改过" }), itemCtx(note.id));
    expect(ok.status).toBe(200);
    expect((await ok.json()).note).toMatchObject({ id: note.id, text: "改过" });
    expect((await item.PATCH(json("PATCH", { text: "" }), itemCtx(note.id))).status).toBe(400);
    expect((await item.PATCH(json("PATCH", { text: "x" }), itemCtx("nt_none"))).status).toBe(404);
    expect(
      (await item.PATCH(json("PATCH", { text: "x" }), itemCtx(note.id, "ep_other"))).status,
    ).toBe(404);
  });

  it("DELETE 204 并删位置；再删 404；项目不可见 404", async () => {
    const note = await created();
    const removed = await item.DELETE(json("DELETE", {}), itemCtx(note.id));
    expect(removed.status).toBe(204);
    const row = (fixture.db as MuvkaDb).select().from(episodeProductionWorkspaces).get();
    expect((row?.structured as { positions: object }).positions).toEqual({});
    expect((await item.DELETE(json("DELETE", {}), itemCtx(note.id))).status).toBe(404);
    fixture.visible = false;
    expect((await item.DELETE(json("DELETE", {}), itemCtx(note.id))).status).toBe(404);
  });
});
