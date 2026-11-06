/**
 * 术语搜索读模型（`projectTextSearch.ts`）：跨章节、事件、剧本、分镜、资产与视频轨命中，
 * 带上下文与 `sourceHash`；文档 `structured` 命中与忙碌对象标阻塞；只读、按项目隔离、超限不截断。
 */
import { join } from "node:path";
import {
  assets,
  chapterEvents,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  tasks,
  users,
  videoTracks,
} from "@muvka/db";
import { describe, expect, it } from "vitest";
import { TEXT_SEARCH_MAX_MATCHES, TextReplaceError, searchProjectText } from "./projectTextSearch";

const OPTIONS = { caseSensitive: false, wholeWord: false };

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  return db;
}

function seed(db: ReturnType<typeof makeDb>) {
  db.insert(novels)
    .values([
      { id: "nvl_1", projectId: "prj_1", title: "Book", createdAt: 1, updatedAt: 1 },
      { id: "nvl_2", projectId: "prj_2", title: "Other Book", createdAt: 1, updatedAt: 1 },
    ] as never)
    .run();
  db.insert(chapters)
    .values([
      {
        id: "chp_1",
        novelId: "nvl_1",
        projectId: "prj_1",
        index: 0,
        title: "Snow Night",
        content: "Mia walked home.",
        createdAt: 1,
      },
      {
        id: "chp_2",
        novelId: "nvl_2",
        projectId: "prj_2",
        index: 0,
        title: "Other",
        content: "Mia elsewhere.",
        createdAt: 1,
      },
    ] as never)
    .run();
  db.insert(chapterEvents)
    .values({
      id: "evt_1",
      projectId: "prj_1",
      chapterId: "chp_1",
      order: 0,
      chapterTitle: "Snow Night Mia",
      characters: ["Mia", "Tom"],
      coreEvent: "Mia meets Tom",
    } as never)
    .run();
  db.insert(scriptWorkspaces)
    .values([
      {
        id: "sw_skel",
        projectId: "prj_1",
        kind: "skeleton",
        content: "Mia arc",
        structured: {},
        updatedAt: 1,
      },
      {
        id: "sw_clip",
        projectId: "prj_1",
        kind: "clip_plan",
        content: "Mia clip",
        structured: {},
        updatedAt: 1,
      },
    ] as never)
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 3,
      name: "Mia returns",
      content: "no match here",
      structured: { scenes: [{ heading: "Mia at the door" }] },
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(storyboards)
    .values([
      {
        id: "stb_1",
        projectId: "prj_1",
        episode: 3,
        order: 3,
        visualPrompt: "Close up of Mia",
        videoDesc: { visual: "Mia smiles", dialogue: [{ speaker: "Mia", line: "Hello" }] },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "stb_busy",
        projectId: "prj_1",
        episode: 3,
        order: 4,
        visualPrompt: "Mia runs",
        generationState: "generating",
        createdAt: 1,
        updatedAt: 1,
      },
    ] as never)
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Mia",
      prompt: "refs @[asset:ast_9] and Mia",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      order: 0,
      prompt: "Mia dances",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
}

describe("searchProjectText (D-613)", () => {
  it("finds matches across chapters, events, scripts, storyboards, assets and tracks with context and sourceHash", () => {
    const db = makeDb();
    seed(db);
    const result = searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS });
    const byId = new Map(result.items.map((item) => [item.objectId, item]));

    expect(byId.get("chp_1")?.fields[0]).toMatchObject({
      ref: { objectKind: "chapter", fieldId: "content", path: ["content"] },
      matches: [{ start: 0, end: 3, before: "", after: " walked home." }],
    });
    expect(byId.get("chp_1")?.group).toBe("chapters");
    // 章节标题含 "Snow Night" 不含 Mia；事件的 characters[i] 与 coreEvent 都命中
    const eventPaths = byId.get("evt_1")?.fields.map((field) => JSON.stringify(field.ref.path));
    expect(eventPaths).toEqual(expect.arrayContaining(['["characters",0]', '["coreEvent"]']));
    expect(byId.get("sw_skel")?.fields).toHaveLength(1);
    expect(byId.get("stb_1")?.fields.map((field) => field.ref.fieldId)).toEqual(
      expect.arrayContaining(["visualPrompt", "videoDesc.visual", "videoDesc.dialogue[i].speaker"]),
    );
    expect(byId.get("ast_1")?.fields.map((field) => field.ref.fieldId)).toEqual(
      expect.arrayContaining(["name", "prompt"]),
    );
    expect(byId.get("trk_1")?.group).toBe("video_tracks");
    // 受保护的引用 token 不命中；其他项目的对象不出现
    expect(byId.has("chp_2")).toBe(false);
    for (const item of result.items) expect(item.sourceHash).toMatch(/^[0-9a-f]{64}$/);

    // sourceHash 随可替换字段变化，不随无关字段变化
    const before = byId.get("chp_1")?.sourceHash;
    db.update(chapters).set({ content: "Mia walked away." }).run();
    const after = searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS }).items.find(
      (item) => item.objectId === "chp_1",
    )?.sourceHash;
    expect(after).not.toBe(before);
    db.update(chapters).set({ summary: "unrelated" }).run();
    expect(
      searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS }).items.find(
        (item) => item.objectId === "chp_1",
      )?.sourceHash,
    ).toBe(after);
  });

  it("blocks documents whose structured data contains the term and busy storyboards", () => {
    const db = makeDb();
    seed(db);
    const items = searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS }).items;
    const byId = new Map(items.map((item) => [item.objectId, item]));
    expect(byId.get("sep_1")?.blocked).toBe("structured_contains_term");
    expect(byId.get("stb_busy")?.blocked).toBe("target_busy");
    expect(byId.get("stb_1")?.blocked).toBeUndefined();

    // 任务中心里关联该对象的活动任务也算忙碌，并附任务 id
    db.insert(tasks)
      .values({
        id: "tsk_1",
        projectId: "prj_1",
        type: "asset_extraction",
        relatedObject: { kind: "asset", id: "ast_1" },
        state: "running",
        createdAt: 1,
      } as never)
      .run();
    const busy = searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS }).items.find(
      (item) => item.objectId === "ast_1",
    );
    expect(busy).toMatchObject({ blocked: "target_busy", busyTaskIds: ["tsk_1"] });
  });

  it("warns about hits in fields that are scanned read-only and never offers them for replacement", () => {
    const db = makeDb();
    seed(db);
    const clip = searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS }).items.find(
      (item) => item.objectId === "sw_clip",
    );
    // clip_plan 是投影型工作区：不在登记表的可替换 kind 里，只给警告、没有可替换字段
    expect(clip).toMatchObject({ fields: [], warnings: ["term_in_unreplaceable_field"] });
    expect(clip?.blocked).toBeUndefined();
    const event = searchProjectText(db, "prj_1", { find: "Snow", options: OPTIONS }).items.find(
      (item) => item.objectId === "evt_1",
    );
    // 事件的 chapter_title 快照只读扫描：命中给警告
    expect(event?.warnings).toEqual(["term_in_unreplaceable_field"]);
    expect(event?.fields).toEqual([]);
  });

  it("filters by group, is read-only and rejects oversized result sets instead of truncating", () => {
    const db = makeDb();
    seed(db);
    const only = searchProjectText(db, "prj_1", {
      find: "Mia",
      options: OPTIONS,
      groups: ["chapters"],
    });
    expect(only.items.map((item) => item.objectId)).toEqual(["chp_1"]);
    expect(only.truncated).toBe(false);

    db.update(chapters)
      .set({ content: "Mia ".repeat(TEXT_SEARCH_MAX_MATCHES + 1) })
      .run();
    expect(() => searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS })).toThrow(
      TextReplaceError,
    );
    try {
      searchProjectText(db, "prj_1", { find: "Mia", options: OPTIONS });
    } catch (error) {
      expect((error as TextReplaceError).code).toBe("replace_too_many_matches");
    }
  });
});
