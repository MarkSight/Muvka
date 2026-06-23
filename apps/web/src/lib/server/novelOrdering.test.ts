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
  deleteChapterEventsAndResequence,
  replaceChapterEventsForChapter,
  replaceProjectChapterEvents,
  selectChapterEventsInStoryOrder,
  selectChaptersForExtractionInStoryOrder,
  selectProjectChaptersInStoryOrder,
  upsertChapterEventsInStoryOrder,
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

  it("returns only written (succeeded) chapters for extraction in chapter order", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0, "succeeded");
    seedChapter(db, "chp_2", 1, "succeeded");
    seedChapter(db, "chp_3", 2, "succeeded");

    const { eligible } = selectChaptersForExtractionInStoryOrder(db, "prj_1", ["chp_3", "chp_1"]);

    expect(eligible.map((row) => row.id)).toEqual(["chp_1", "chp_3"]);
  });

  it("skips unwritten chapters instead of queuing doomed extractions", () => {
    // Regression: extraction used to enqueue for any chapter id, so an unwritten
    // chapter produced "Model returned no extractable events" and polluted the
    // timeline. Unwritten chapters are now reported as skipped, never queued.
    const db = makeDb();
    seedChapter(db, "chp_1", 0, "succeeded");
    seedChapter(db, "chp_2", 1, "idle"); // not yet written
    seedChapter(db, "chp_3", 2, "generating"); // mid-write

    const { eligible, skipped } = selectChaptersForExtractionInStoryOrder(db, "prj_1", [
      "chp_1",
      "chp_2",
      "chp_3",
    ]);

    expect(eligible.map((row) => row.id)).toEqual(["chp_1"]);
    expect(skipped.map((row) => row.id).sort()).toEqual(["chp_2", "chp_3"]);
  });

  it("returns all project chapters in story order for downstream imports", () => {
    const db = makeDb();
    seedChapter(db, "chp_3", 2);
    seedChapter(db, "chp_1", 0);
    seedChapter(db, "chp_2", 1);

    expect(selectProjectChaptersInStoryOrder(db, "prj_1").map((row) => row.id)).toEqual([
      "chp_1",
      "chp_2",
      "chp_3",
    ]);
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

  it("inserts at a chapter position, shifts later events, and derives the chapter title", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    replaceChapterEventsForChapter(db, "prj_1", "chp_1", [
      eventInput("first"),
      eventInput("third"),
    ]);

    upsertChapterEventsInStoryOrder(db, "prj_1", [
      { ...eventInput("second"), chapterId: "chp_1", chapterTitle: "wrong", order: 1 },
    ]);

    const rows = selectChapterEventsInStoryOrder(db, "prj_1");
    expect(rows.map((row) => [row.order, row.chapterTitle, row.coreEvent])).toEqual([
      [0, "Chapter 1", "first"],
      [1, "Chapter 1", "second"],
      [2, "Chapter 1", "third"],
    ]);
  });

  it("moves an existing event between chapters and compacts both chapter sequences", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    seedChapter(db, "chp_2", 1);
    const [firstId, movedId] = replaceChapterEventsForChapter(db, "prj_1", "chp_1", [
      eventInput("first"),
      eventInput("move me"),
    ]);
    replaceChapterEventsForChapter(db, "prj_1", "chp_2", [eventInput("last")]);

    upsertChapterEventsInStoryOrder(db, "prj_1", [
      { ...eventInput("moved"), id: movedId, chapterId: "chp_2", order: 0 },
    ]);

    const rows = selectChapterEventsInStoryOrder(db, "prj_1");
    expect(rows.map((row) => [row.id, row.chapterIndex, row.eventIndex, row.coreEvent])).toEqual([
      [firstId, 0, 0, "first"],
      [movedId, 1, 0, "moved"],
      [expect.any(String), 1, 1, "last"],
    ]);
  });

  it("compacts event order after deleting selected events", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    const ids = replaceChapterEventsForChapter(db, "prj_1", "chp_1", [
      eventInput("first"),
      eventInput("remove"),
      eventInput("last"),
    ]);

    expect(deleteChapterEventsAndResequence(db, "prj_1", { ids: [ids[1]!] })).toBe(1);

    const rows = selectChapterEventsInStoryOrder(db, "prj_1");
    expect(rows.map((row) => [row.order, row.coreEvent])).toEqual([
      [0, "first"],
      [1, "last"],
    ]);
  });

  it("rejects events whose chapter does not belong to the project", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);

    expect(() =>
      upsertChapterEventsInStoryOrder(db, "other_project", [
        { ...eventInput("invalid"), chapterId: "chp_1" },
      ]),
    ).toThrow(/chapter_not_found/);
  });

  it("rolls back a project-wide replacement when any event has an invalid chapter", () => {
    const db = makeDb();
    seedChapter(db, "chp_1", 0);
    replaceChapterEventsForChapter(db, "prj_1", "chp_1", [eventInput("existing")]);

    expect(() =>
      replaceProjectChapterEvents(db, "prj_1", [
        { ...eventInput("valid"), chapterId: "chp_1" },
        { ...eventInput("invalid"), chapterId: "missing" },
      ]),
    ).toThrow(/chapter_not_found/);

    expect(selectChapterEventsInStoryOrder(db, "prj_1").map((row) => row.coreEvent)).toEqual([
      "existing",
    ]);
  });
});

function eventInput(coreEvent: string) {
  return {
    characters: [] as string[],
    coreEvent,
    mainPlotRelevance: 5,
    informationDensity: 5,
    estimatedDurationSec: 30,
    emotionalIntensity: 5,
    adaptationValue: 5,
    notes: "",
  };
}
