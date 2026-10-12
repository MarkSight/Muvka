import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "../index.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface JournalEntry {
  idx: number;
  tag: string;
}

/** 只含 idx 15 之前迁移的目录，即「上一版发布」的真实旧表形状。 */
function previousReleaseMigrations(): string {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
    entries: JournalEntry[];
  };
  const entries = journal.entries.filter((entry) => entry.idx < 15);
  const folder = mkdtempSync(join(tmpdir(), "markartland-sheet-confirm-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  for (const entry of entries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries }),
  );
  return folder;
}

function columns(db: ReturnType<typeof createDb>) {
  return db.$client.prepare('PRAGMA table_info("assets")').all() as {
    name: string;
    notnull: number;
    dflt_value: string | null;
  }[];
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("assets.sheet_confirmed_image_path 迁移", () => {
  it("旧库升级后只把存量角色的当前图标为已确认，其余行保持 NULL，重跑一致", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseMigrations() });
    expect(columns(db).map((column) => column.name)).not.toContain("sheet_confirmed_image_path");
    const insert = db.$client.prepare(
      "INSERT INTO assets (id, project_id, type, name, generated_image_path, reference_image_path, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    insert.run("c1", "p1", "character", "有图角色", "a.png", "r.png", 1, 1);
    insert.run("c2", "p1", "character", "只有参考图", null, "r2.png", 1, 1);
    insert.run("c3", "p1", "character", "无图角色", null, null, 1, 1);
    insert.run("s1", "p1", "scene", "场景", "s.png", null, 1, 1);

    runMigrations(db);
    runMigrations(db);

    const column = columns(db).find((entry) => entry.name === "sheet_confirmed_image_path");
    expect(column?.notnull).toBe(0);
    expect(column?.dflt_value).toBeNull();
    const rows = db.$client
      .prepare("SELECT id, sheet_confirmed_image_path AS confirmed FROM assets ORDER BY id")
      .all();
    expect(rows).toEqual([
      { id: "c1", confirmed: "a.png" },
      { id: "c2", confirmed: "r2.png" },
      { id: "c3", confirmed: null },
      { id: "s1", confirmed: null },
    ]);
  });

  it("全新库直接带有该列", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    expect(columns(db).map((column) => column.name)).toContain("sheet_confirmed_image_path");
  });
});
