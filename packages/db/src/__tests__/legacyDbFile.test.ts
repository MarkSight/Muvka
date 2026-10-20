import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../client.js";

describe("legacy database file migration", () => {
  let root: string;
  let originalDataDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "muvka-db-file-"));
    originalDataDir = process.env.MUVKA_DATA_DIR;
    process.env.MUVKA_DATA_DIR = root;
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("renames markartland.sqlite to muvka.sqlite before opening", () => {
    const legacyPath = join(root, "markartland.sqlite");
    const legacy = new Database(legacyPath);
    legacy.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('legacy')");
    legacy.close();

    const db = createDb();
    const row = db.$client.prepare("SELECT value FROM marker").get() as { value: string };
    expect(row.value).toBe("legacy");
    db.$client.close();

    expect(existsSync(join(root, "muvka.sqlite"))).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
  });

  it("keeps an existing muvka.sqlite instead of overwriting it with the old file", () => {
    const current = new Database(join(root, "muvka.sqlite"));
    current.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('current')");
    current.close();
    const legacy = new Database(join(root, "markartland.sqlite"));
    legacy.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('legacy')");
    legacy.close();

    const db = createDb();
    const row = db.$client.prepare("SELECT value FROM marker").get() as { value: string };
    expect(row.value).toBe("current");
    db.$client.close();
    expect(existsSync(join(root, "markartland.sqlite"))).toBe(true);
  });
});
