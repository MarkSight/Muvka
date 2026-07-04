import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

describe("project trash migration", () => {
  it("adds non-destructive trash columns to existing projects", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO projects VALUES ('prj_1', 'usr_1', 'Old project', 1, 1);
    `);

    sqlite.exec(
      readFileSync(join(__dirname, "../../drizzle/0015_project_trash.sql"), "utf8").replaceAll(
        "--> statement-breakpoint",
        "",
      ),
    );

    expect(
      sqlite
        .prepare("SELECT deleted_at, purge_media_kinds FROM projects WHERE id = ?")
        .get("prj_1"),
    ).toEqual({ deleted_at: 0, purge_media_kinds: "[]" });
  });
});
