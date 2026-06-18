import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  assertChapterWritingAllowed,
  selectChapterEventsInStoryOrder,
  selectChaptersForExtractionInStoryOrder,
} from "./novelOrdering";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Novel",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(novels)
    .values({
      id: "nvl_1",
      projectId: "prj_1",
      title: "Novel",
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: "idea",
      styleId: "",
      setup: {},
      status: "outlined",
      createdAt: 1,
    })
    .run();
  return db;
}

function seedChapter(
  db: ReturnType<typeof makeDb>,
  id: string,
  index: number,
  writeState = "idle",
) {
  db.insert(chapters)
    .values({
      id,
      novelId: "nvl_1",
      projectId: "prj_1",
      index,
      title: `Chapter ${index + 1}`,
      content: writeState === "succeeded" ? `content ${index + 1}` : "",
      outline: `outline ${index + 1}`,
      wordCount: writeState === "succeeded" ? 10 : 0,
      writeState,
    })
    .run();
}

describe("novel ordering helpers", () => {
  it("returns chapter events in chapter order, then in-chapter event order", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    seedChapter(db, "chp_2", 1);
    seedChapter(db, "chp_3", 2);

    for (const [chapterId, order] of [
      ["chp_2", 0],
      ["chp_1", 1],
      ["chp_3", 0],
      ["chp_1", 0],
      ["chp_2", 1],
      ["chp_3", 1],
    ] as const) {
      db.insert(chapterEvents)
        .values({
          id: `evt_${chapterId}_${order}`,
          projectId: "prj_1",
          chapterId,
          order,
          chapterTitle: chapterId,
          characters: [],
          coreEvent: `${chapterId}:${order}`,
        })
        .run();
    }

    const rows = selectChapterEventsInStoryOrder(db, "prj_1");

    expect(rows.map((row) => row.coreEvent)).toEqual([
      "chp_1:0",
      "chp_1:1",
      "chp_2:0",
      "chp_2:1",
      "chp_3:0",
      "chp_3:1",
    ]);
    expect(rows.map((row) => [row.chapterIndex, row.eventIndex])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
  });

  it("returns selected chapters for extraction in chapter order", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    seedChapter(db, "chp_2", 1);
    seedChapter(db, "chp_3", 2);

    const rows = selectChaptersForExtractionInStoryOrder(db, "prj_1", ["chp_3", "chp_1"]);

    expect(rows.map((row) => row.id)).toEqual(["chp_1", "chp_3"]);
  });

  it("blocks writing a later chapter before the first unfinished chapter", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0, "idle");
    seedChapter(db, "chp_2", 1, "idle");

    expect(() => assertChapterWritingAllowed(db, "prj_1", ["chp_2"], undefined)).toThrow(
      /chapter_sequence_blocked/,
    );
  });

  it("allows reworking an already written chapter with an instruction", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0, "succeeded");
    seedChapter(db, "chp_2", 1, "idle");

    expect(() =>
      assertChapterWritingAllowed(db, "prj_1", ["chp_1"], "make the ending sharper"),
    ).not.toThrow();
  });
});
