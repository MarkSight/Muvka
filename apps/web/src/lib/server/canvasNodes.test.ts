import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  CanvasNodeCreationError,
  SERVER_OWNED_LAYOUT_KEYS,
  createCanvasNote,
  createConnectedCanvasNode,
  deleteCanvasNote,
  mergeServerOwnedLayout,
  updateCanvasNoteText,
} from "./canvasNodes";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      prompt: "identity prompt",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("connected canvas node creation", () => {
  it("regression: creates a variation and persists its empty-drop position atomically（2026-06-21）", () => {
    const db = makeDb();
    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "asset", id: "ast_1" },
      nodeType: "derived",
      name: "Night look",
      variationKind: "time_of_day",
      position: { x: 300, y: 140 },
    });

    const row = db.select().from(derivedAssets).where(eq(derivedAssets.id, result.nodeId)).get();
    const layout = db.select().from(episodeProductionWorkspaces).get()?.structured;
    expect(row).toMatchObject({
      baseAssetId: "ast_1",
      name: "Night look",
      kind: "time_of_day",
      prompt: "identity prompt",
    });
    expect(layout?.positions).toMatchObject({ [`da:${result.nodeId}`]: { x: 300, y: 140 } });
  });

  it("creates a storyboard, its required track projection, joins and positions in one transaction", () => {
    const db = makeDb();
    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "asset", id: "ast_1" },
      nodeType: "storyboard",
      position: { x: 420, y: 220 },
    });

    const board = db.select().from(storyboards).where(eq(storyboards.id, result.nodeId)).get();
    const assetLink = db.select().from(storyboardAssets).get();
    const track = db.select().from(videoTracks).get();
    const trackLink = db.select().from(videoTrackStoryboards).get();
    const positions = db.select().from(episodeProductionWorkspaces).get()?.structured.positions;
    expect(board?.relatedAssetIds).toEqual(["ast_1"]);
    expect(assetLink).toMatchObject({ storyboardId: result.nodeId, assetId: "ast_1" });
    expect(track).toMatchObject({ storyboardId: result.nodeId, scriptEpisodeId: "ep_1" });
    expect(trackLink).toMatchObject({ videoTrackId: track?.id, storyboardId: result.nodeId });
    expect(positions).toMatchObject({
      [`sb:${result.nodeId}`]: { x: 420, y: 220 },
      [`tr:${track?.id}`]: { x: 740, y: 220 },
    });
  });

  it("creates a forward storyboard-to-track node and relation", () => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        episode: 1,
        order: 0,
        durationSec: 4,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = createConnectedCanvasNode(db, {
      projectId: "prj_1",
      episodeId: "ep_1",
      source: { kind: "storyboard", id: "sb_1" },
      nodeType: "track",
      position: { x: 800, y: 180 },
    });

    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, result.nodeId)).get(),
    ).toMatchObject({ storyboardId: "sb_1", durationSec: 4 });
    expect(db.select().from(videoTrackStoryboards).get()).toMatchObject({
      videoTrackId: result.nodeId,
      storyboardId: "sb_1",
    });
  });

  it("rejects reverse or incompatible creation without leaving rows", () => {
    const db = makeDb();
    expect(() =>
      createConnectedCanvasNode(db, {
        projectId: "prj_1",
        episodeId: "ep_1",
        source: { kind: "asset", id: "ast_1" },
        nodeType: "track",
        position: { x: 1, y: 2 },
      }),
    ).toThrowError(CanvasNodeCreationError);
    expect(db.select().from(videoTracks).all()).toEqual([]);
    expect(db.select().from(episodeProductionWorkspaces).all()).toEqual([]);
  });
});

describe("画布备注命令（D-1103）", () => {
  const base = { projectId: "prj_1", episodeId: "ep_1" };

  function notesOf(db: ReturnType<typeof makeDb>) {
    const row = db.select().from(episodeProductionWorkspaces).get();
    return (row?.structured ?? {}) as {
      notes?: Array<{ id: string; text: string; createdAt: number; updatedAt: number }>;
      positions?: Record<string, { x: number; y: number }>;
    };
  }

  it("新建备注：写入 notes 与 positions['nt:<id>']，没有布局行时新建一行并保留其他位置", () => {
    const db = makeDb();
    const first = createCanvasNote(db, { ...base, text: "第一条", position: { x: 10, y: 20 } });
    if (!first.ok) throw new Error(first.code);
    expect(first.note).toMatchObject({ text: "第一条" });
    expect(first.note.id).toMatch(/^nt_/);
    expect(first.positions).toEqual({ [`nt:${first.note.id}`]: { x: 10, y: 20 } });

    // 已有布局行：其他节点位置与未知键原样保留。
    const row = db.select().from(episodeProductionWorkspaces).get();
    db.update(episodeProductionWorkspaces)
      .set({
        structured: {
          ...(row?.structured as object),
          positions: { ...notesOf(db).positions, "as:1": { x: 1, y: 2 } },
          view: { scale: 2 },
        },
      })
      .where(eq(episodeProductionWorkspaces.id, row?.id ?? ""))
      .run();
    const second = createCanvasNote(db, { ...base, text: "第二条", position: { x: 30, y: 40 } });
    if (!second.ok) throw new Error(second.code);
    const structured = notesOf(db) as Record<string, unknown> & ReturnType<typeof notesOf>;
    expect(structured.notes?.map((note) => note.text)).toEqual(["第一条", "第二条"]);
    expect(structured.positions).toMatchObject({
      "as:1": { x: 1, y: 2 },
      [`nt:${first.note.id}`]: { x: 10, y: 20 },
      [`nt:${second.note.id}`]: { x: 30, y: 40 },
    });
    expect(structured.view).toEqual({ scale: 2 });
    expect(db.select().from(episodeProductionWorkspaces).all()).toHaveLength(1);
  });

  it("文本为空白或超过 4000 字、位置不是有限数：invalid_input，不写行", () => {
    const db = makeDb();
    expect(createCanvasNote(db, { ...base, text: "  \n", position: { x: 0, y: 0 } })).toEqual({
      ok: false,
      code: "invalid_input",
    });
    expect(
      createCanvasNote(db, { ...base, text: "字".repeat(4001), position: { x: 0, y: 0 } }),
    ).toEqual({ ok: false, code: "invalid_input" });
    expect(createCanvasNote(db, { ...base, text: "x", position: { x: Number.NaN, y: 0 } })).toEqual(
      { ok: false, code: "invalid_input" },
    );
    expect(
      createCanvasNote(db, { ...base, text: "字".repeat(4000), position: { x: 0, y: 0 } }).ok,
    ).toBe(true);
    expect(notesOf(db).notes).toHaveLength(1);
  });

  it("每集最多 500 条，满了返回 notes_limit_reached", () => {
    const db = makeDb();
    const seed = Array.from({ length: 500 }, (_, i) => ({
      id: `nt_seed${i}`,
      text: `n${i}`,
      createdAt: 1,
      updatedAt: 1,
    }));
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        kind: "infinite_canvas",
        content: "",
        structured: { notes: seed, positions: {} },
        updatedAt: 1,
      })
      .run();
    expect(createCanvasNote(db, { ...base, text: "第501条", position: { x: 0, y: 0 } })).toEqual({
      ok: false,
      code: "notes_limit_reached",
    });
    expect(notesOf(db).notes).toHaveLength(500);
  });

  it("项目或分集不匹配：not_found，且不建布局行", () => {
    const db = makeDb();
    expect(
      createCanvasNote(db, {
        projectId: "prj_1",
        episodeId: "ep_other",
        text: "x",
        position: { x: 0, y: 0 },
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(
      createCanvasNote(db, {
        projectId: "prj_none",
        episodeId: "ep_1",
        text: "x",
        position: { x: 0, y: 0 },
      }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(db.select().from(episodeProductionWorkspaces).all()).toEqual([]);
  });

  it("修改文本只改 text 与 updatedAt；备注不存在 not_found", () => {
    const db = makeDb();
    const created = createCanvasNote(db, { ...base, text: "旧", position: { x: 5, y: 6 } });
    if (!created.ok) throw new Error(created.code);
    const updated = updateCanvasNoteText(db, { ...base, noteId: created.note.id, text: "新" });
    if (!updated.ok) throw new Error(updated.code);
    expect(updated.note).toMatchObject({
      id: created.note.id,
      text: "新",
      createdAt: created.note.createdAt,
    });
    expect(updated.note.updatedAt).toBeGreaterThanOrEqual(created.note.updatedAt);
    expect(notesOf(db).positions?.[`nt:${created.note.id}`]).toEqual({ x: 5, y: 6 });
    expect(updateCanvasNoteText(db, { ...base, noteId: "nt_none", text: "x" })).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(updateCanvasNoteText(db, { ...base, noteId: created.note.id, text: "" })).toEqual({
      ok: false,
      code: "invalid_input",
    });
  });

  it("删除备注同时删它的位置，其他备注与位置不动；再删 not_found", () => {
    const db = makeDb();
    const a = createCanvasNote(db, { ...base, text: "a", position: { x: 1, y: 1 } });
    const b = createCanvasNote(db, { ...base, text: "b", position: { x: 2, y: 2 } });
    if (!a.ok || !b.ok) throw new Error("fixture");
    expect(deleteCanvasNote(db, { ...base, noteId: a.note.id })).toEqual({ ok: true });
    expect(notesOf(db).notes?.map((note) => note.id)).toEqual([b.note.id]);
    expect(notesOf(db).positions).toEqual({ [`nt:${b.note.id}`]: { x: 2, y: 2 } });
    expect(deleteCanvasNote(db, { ...base, noteId: a.note.id })).toEqual({
      ok: false,
      code: "not_found",
    });
  });

  it("旧布局行的 notes 不合法时按空数组处理，不抛错", () => {
    const db = makeDb();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_legacy",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        kind: "infinite_canvas",
        content: "",
        structured: { notes: "garbage", positions: {} },
        updatedAt: 1,
      })
      .run();
    const created = createCanvasNote(db, { ...base, text: "ok", position: { x: 0, y: 0 } });
    expect(created.ok).toBe(true);
    expect(notesOf(db).notes).toHaveLength(1);
  });
});

describe("mergeServerOwnedLayout", () => {
  it("请求体里的 notes 一律被当前行的 notes 覆盖；当前行没有 notes 时丢弃请求体的 notes", () => {
    expect(SERVER_OWNED_LAYOUT_KEYS).toEqual(["notes"]);
    const current = { notes: [{ id: "nt_1" }], positions: { a: { x: 0, y: 0 } } };
    expect(
      mergeServerOwnedLayout(current, { notes: [], positions: { b: { x: 1, y: 1 } }, view: 1 }),
    ).toEqual({ notes: [{ id: "nt_1" }], positions: { b: { x: 1, y: 1 } }, view: 1 });
    expect(mergeServerOwnedLayout({ positions: {} }, { notes: [{ id: "x" }], view: 2 })).toEqual({
      view: 2,
    });
    expect(mergeServerOwnedLayout(undefined, { notes: [1], view: 3 })).toEqual({ view: 3 });
  });
});
