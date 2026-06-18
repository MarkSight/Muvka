import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

describe("story event ordering migration", () => {
  it("normalizes legacy chapter and event positions before enforcing uniqueness", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE chapters (
        id TEXT PRIMARY KEY NOT NULL,
        novel_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        title TEXT NOT NULL
      );
      CREATE TABLE chapter_events (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        chapter_id TEXT NOT NULL,
        ord INTEGER NOT NULL,
        chapter_title TEXT NOT NULL
      );
      INSERT INTO chapters VALUES
        ('chapter_b', 'novel_1', 'project_1', 4, 'Second'),
        ('chapter_a', 'novel_1', 'project_1', 4, 'First');
      INSERT INTO chapter_events VALUES
        ('event_b', 'wrong_project', 'chapter_a', 8, 'Wrong'),
        ('event_a', 'wrong_project', 'chapter_a', 8, 'Wrong');
    `);
    const migration = readFileSync(
      new URL("../../drizzle/0010_story_event_ordering.sql", import.meta.url),
      "utf8",
    );

    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement);
    }

    expect(sqlite.prepare("SELECT id, idx FROM chapters ORDER BY idx").all()).toEqual([
      { id: "chapter_a", idx: 0 },
      { id: "chapter_b", idx: 1 },
    ]);
    expect(
      sqlite
        .prepare("SELECT id, project_id, chapter_title, ord FROM chapter_events ORDER BY ord")
        .all(),
    ).toEqual([
      { id: "event_a", project_id: "project_1", chapter_title: "First", ord: 0 },
      { id: "event_b", project_id: "project_1", chapter_title: "First", ord: 1 },
    ]);
    expect(() =>
      sqlite.prepare("UPDATE chapter_events SET ord = 0 WHERE id = 'event_b'").run(),
    ).toThrow(/unique/i);
  });
});
