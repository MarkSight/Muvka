import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  characterBios,
  createDb,
  episodeOutlines,
  novelMemory,
  novels,
  projects,
  runMigrations,
  storyBible,
  users,
  worldbuilding,
} from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createNovel,
  deleteNovels,
  replaceChapterEvents,
  replaceChapters,
  replaceCharacterBios,
  replaceEpisodeOutlines,
  replaceWorldbuilding,
  saveAuthoredNovelSetup,
  updateNovel,
  upsertNovelMemory,
  upsertStoryBible,
} from "./narrativeCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"])
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  return db;
}

const context = (projectId = "prj_1") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: `op_${projectId}`,
});

describe("narrative commands", () => {
  it("creates and updates one novel without replacing siblings", () => {
    const db = makeDb();
    expect(createNovel(db, context(), { id: "nov_1", title: "One" })).toMatchObject({ ok: true });
    expect(createNovel(db, context(), { id: "nov_2", title: "Two" })).toMatchObject({ ok: true });
    expect(updateNovel(db, context(), "nov_1", { title: "Changed" })).toMatchObject({
      ok: true,
      value: { title: "Changed" },
    });
    expect(db.select().from(novels).where(eq(novels.projectId, "prj_1")).all()).toHaveLength(2);
  });

  it("saves project-prefilled setup once and preserves explicitly cleared values", () => {
    const db = makeDb();
    const first = saveAuthoredNovelSetup(db, context(), {
      title: "Project title",
      idea: "Project brief\nsecond line",
      setup: { chapterTargetWords: 2000, targetChapters: 12, tone: "", extra: "keep me" },
    });
    expect(first).toMatchObject({ ok: true, value: { mode: "authored" } });

    const cleared = saveAuthoredNovelSetup(db, context(), {
      title: "Edited title",
      idea: "",
      setup: { chapterTargetWords: null, targetChapters: null, tone: "" },
    });
    expect(cleared).toMatchObject({
      ok: true,
      value: {
        title: "Edited title",
        idea: "",
        setup: {
          chapterTargetWords: null,
          targetChapters: null,
          tone: "",
          extra: "keep me",
          projectPrefillVersion: 1,
        },
      },
    });

    const repeated = saveAuthoredNovelSetup(db, context(), {
      title: "Edited title",
      idea: "",
      setup: { chapterTargetWords: null, targetChapters: null, tone: "" },
    });
    expect(repeated).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(novels).where(eq(novels.projectId, "prj_1")).all()).toHaveLength(1);
  });

  it("does not replace an imported novel with an authored setup", () => {
    const db = makeDb();
    createNovel(db, context(), { id: "nov_import", title: "Imported", mode: "import" });

    expect(
      saveAuthoredNovelSetup(db, context(), {
        title: "Project title",
        idea: "Project brief",
        setup: {},
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(novels).where(eq(novels.projectId, "prj_1")).all()).toHaveLength(1);
  });

  it("rejects a foreign novel and cascades chapter children", () => {
    const db = makeDb();
    createNovel(db, context("prj_2"), { id: "nov_foreign", title: "Foreign" });
    expect(replaceChapters(db, context(), "nov_foreign", [])).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });

    createNovel(db, context(), { id: "nov_1", title: "Owned" });
    replaceChapters(db, context(), "nov_1", [
      { id: "ch_1", novelId: "nov_1", index: 0, title: "Chapter" },
    ]);
    replaceChapterEvents(db, context(), { chapterId: "ch_1" }, [
      { id: "evt_1", chapterId: "ch_1", coreEvent: "Event" },
    ]);
    expect(deleteNovels(db, context(), ["nov_1", "nov_foreign"])).toMatchObject({
      ok: true,
      value: { count: 1, deletedIds: ["nov_1"] },
    });
    expect(db.select().from(chapters).all()).toHaveLength(0);
    expect(db.select().from(chapterEvents).all()).toHaveLength(0);
    expect(db.select().from(novels).where(eq(novels.id, "nov_foreign")).get()).toBeTruthy();
  });

  it("replaces an empty chapter scope", () => {
    const db = makeDb();
    createNovel(db, context(), { id: "nov_1", title: "Owned" });
    replaceChapters(db, context(), "nov_1", [
      { id: "ch_1", novelId: "nov_1", index: 0, title: "Chapter" },
    ]);
    replaceChapterEvents(db, context(), { chapterId: "ch_1" }, [
      { chapterId: "ch_1", coreEvent: "Old" },
    ]);
    expect(replaceChapterEvents(db, context(), { chapterId: "ch_1" }, [])).toMatchObject({
      ok: true,
      value: [],
    });
    expect(db.select().from(chapterEvents).all()).toHaveLength(0);
    expect(replaceChapters(db, context(), "nov_1", [])).toMatchObject({ ok: true, value: [] });
    expect(db.select().from(chapters).all()).toHaveLength(0);
  });

  it("preserves event story order through the shared ordering owner", () => {
    const db = makeDb();
    createNovel(db, context(), { id: "nov_1", title: "Owned" });
    replaceChapters(db, context(), "nov_1", [
      { id: "ch_1", novelId: "nov_1", index: 0, title: "Chapter" },
    ]);
    expect(
      replaceChapterEvents(db, context(), { chapterId: "ch_1" }, [
        { id: "evt_b", chapterId: "ch_1", coreEvent: "B" },
        { id: "evt_a", chapterId: "ch_1", coreEvent: "A" },
      ]),
    ).toMatchObject({ ok: true });
    expect(
      db
        .select({ id: chapterEvents.id, order: chapterEvents.order })
        .from(chapterEvents)
        .orderBy(asc(chapterEvents.order))
        .all(),
    ).toEqual([
      { id: "evt_b", order: 0 },
      { id: "evt_a", order: 1 },
    ]);
  });

  it("deletes bible and memory with their parent novel without foreign-key failures", () => {
    const db = makeDb();
    createNovel(db, context(), { id: "nov_1", title: "Owned" });
    expect(upsertStoryBible(db, context(), { novelId: "nov_1", content: "Bible" })).toMatchObject({
      ok: true,
    });
    expect(
      upsertNovelMemory(db, context(), { novelId: "nov_1", rollingSynopsis: "Memory" }),
    ).toMatchObject({ ok: true });
    expect(deleteNovels(db, context(), ["nov_1"])).toMatchObject({ ok: true, value: { count: 1 } });
    expect(db.select().from(storyBible).all()).toHaveLength(0);
    expect(db.select().from(novelMemory).all()).toHaveLength(0);
  });

  it("replaces setting collections within project scope and is repeatable", () => {
    const db = makeDb();
    const bio = { id: "bio_1", projectId: "prj_1", name: "Hero" };
    const world = {
      id: "wld_1",
      projectId: "prj_1",
      title: "City",
      content: "World",
      updatedAt: 1,
    };
    const outline = { id: "eol_1", projectId: "prj_1", episode: 1 };
    for (let run = 0; run < 2; run += 1) {
      expect(replaceCharacterBios(db, context(), [bio])).toMatchObject({ ok: true });
      expect(replaceWorldbuilding(db, context(), [world])).toMatchObject({ ok: true });
      expect(replaceEpisodeOutlines(db, context(), [outline])).toMatchObject({ ok: true });
    }
    expect(db.select().from(characterBios).all()).toHaveLength(1);
    expect(db.select().from(worldbuilding).all()).toHaveLength(1);
    expect(db.select().from(episodeOutlines).all()).toHaveLength(1);
    expect(replaceCharacterBios(db, context(), [])).toMatchObject({ ok: true, value: [] });
    expect(db.select().from(characterBios).all()).toHaveLength(0);
    expect(replaceWorldbuilding(db, context(), [{ ...world, projectId: "prj_2" }])).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
  });
});
