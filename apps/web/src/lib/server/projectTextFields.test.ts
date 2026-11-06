/**
 * 可替换字段登记表：每个字段都落到一个真实存在的写入命令；表里列出的命令必须能在外层事务内调用。
 *
 * 外层事务嵌套用真实内存库验证：命令内部自开的事务在外层事务里以保存点执行，
 * 外层抛错时它们写进去的行必须一起回滚，外层成功时一起提交。
 */
import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptWorkspaces,
  storyBible,
  storyboards,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./dataObjects/documentCommands";
import {
  createNovel,
  patchChapterEvent,
  upsertNovelMemory,
  upsertStoryBible,
} from "./dataObjects/narrativeCommands";
import { createStoryboard, editStoryboard } from "./dataObjects/storyboardCommands";
import {
  READ_ONLY_TEXT_FIELDS,
  REPLACEABLE_TEXT_FIELDS,
  TEXT_FIELD_COMMANDS,
} from "./projectTextFields";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

const context = (expectedVersion?: number) => ({
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: `op_${expectedVersion ?? "new"}`,
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
});

describe("replaceable text field registry", () => {
  it("every registered field maps to an existing command and every listed command accepts an outer transaction", () => {
    const seen = new Set<string>();
    for (const spec of REPLACEABLE_TEXT_FIELDS) {
      expect(typeof TEXT_FIELD_COMMANDS[spec.command]).toBe("function");
      expect(spec.fields.length).toBeGreaterThan(0);
      expect(new Set(spec.fields).size).toBe(spec.fields.length);
      const key = `${spec.objectKind}:${(spec.kinds ?? []).join(",")}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    expect(REPLACEABLE_TEXT_FIELDS.map((spec) => spec.objectKind)).toEqual([
      "novel",
      "chapter",
      "chapter_event",
      "story_bible",
      "novel_memory",
      "character_bio",
      "worldbuilding",
      "episode_outline",
      "script_workspace",
      "script_episode",
      "episode_workspace",
      "asset",
      "derived_asset",
      "storyboard",
      "video_track",
    ]);
    expect(
      REPLACEABLE_TEXT_FIELDS.find((spec) => spec.objectKind === "script_workspace")?.kinds,
    ).toEqual(["skeleton", "strategy"]);
    expect(
      REPLACEABLE_TEXT_FIELDS.find((spec) => spec.objectKind === "episode_workspace")?.kinds,
    ).toEqual(["shooting_plan", "asset_list"]);
    // 写入需要期望版本的对象：文档类三种
    expect(
      REPLACEABLE_TEXT_FIELDS.filter((spec) => spec.expectedVersion).map((spec) => spec.objectKind),
    ).toEqual(["script_workspace", "script_episode", "episode_workspace"]);
  });

  it("lists the v1 read-only surfaces as warnings only", () => {
    const labels = READ_ONLY_TEXT_FIELDS.map(
      (entry) => `${entry.objectKind}:${entry.field ?? "*"}`,
    );
    expect(labels).toEqual(
      expect.arrayContaining([
        "script_workspace:clip_plan",
        "episode_workspace:storyboard_table",
        "storyboard:blocking",
        "chapter_event:chapter_title",
        "creative_memory:*",
      ]),
    );
    for (const entry of READ_ONLY_TEXT_FIELDS) expect(entry.reason.length).toBeGreaterThan(0);
  });

  it("commands that open their own transaction nest as savepoints inside an outer transaction", () => {
    const db = makeDb();
    const novel = createNovel(db, context(), { id: "nov_1", title: "N" });
    if (!novel.ok) throw new Error("novel setup failed");
    const episode = saveScriptEpisode(db, context(), { episode: 1, name: "EP1", content: "x" });
    if (!episode.ok) throw new Error("episode setup failed");
    const storyboard = createStoryboard(db, context(), { id: "stb_1", order: 0 });
    if (!storyboard.ok) throw new Error("storyboard setup failed");
    db.insert(chapters)
      .values({
        id: "ch_1",
        projectId: "prj_1",
        novelId: "nov_1",
        index: 0,
        title: "c",
        content: "",
      })
      .run();
    db.insert(chapterEvents)
      .values({
        id: "evt_1",
        projectId: "prj_1",
        chapterId: "ch_1",
        order: 0,
        chapterTitle: "t",
        coreEvent: "旧词",
      })
      .run();

    const writeAll = (tx: Parameters<typeof saveScriptWorkspace>[0]) => {
      saveScriptWorkspace(tx, context(), { kind: "skeleton", content: "骨架" });
      saveEpisodeWorkspace(tx, context(), {
        scriptEpisodeId: episode.value.id,
        kind: "shooting_plan",
        content: "拍摄",
      });
      upsertStoryBible(tx, context(), { novelId: "nov_1", content: "设定" });
      upsertNovelMemory(tx, context(), { novelId: "nov_1", tail: "尾" });
      editStoryboard(tx, context(), "stb_1", { visualPrompt: "画面" });
      patchChapterEvent(tx, "prj_1", "evt_1", { action: "edit", coreEvent: "新词" }, 5);
    };
    const counts = () => ({
      workspaces: db.select().from(scriptWorkspaces).all().length,
      epWorkspaces: db.select().from(episodeProductionWorkspaces).all().length,
      bible: db.select().from(storyBible).all().length,
      prompt: db.select().from(storyboards).where(eq(storyboards.id, "stb_1")).get()?.visualPrompt,
      event: db.select().from(chapterEvents).where(eq(chapterEvents.id, "evt_1")).get()?.coreEvent,
    });

    expect(() =>
      db.transaction((tx) => {
        writeAll(tx);
        throw new Error("outer failure");
      }),
    ).toThrow("outer failure");
    expect(counts()).toEqual({
      workspaces: 0,
      epWorkspaces: 0,
      bible: 0,
      prompt: "",
      event: "旧词",
    });

    db.transaction((tx) => writeAll(tx));
    expect(counts()).toEqual({
      workspaces: 1,
      epWorkspaces: 1,
      bible: 1,
      prompt: "画面",
      event: "新词",
    });
  });
});
