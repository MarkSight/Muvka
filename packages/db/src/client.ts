import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type MarkArtLandDb = ReturnType<typeof createDb>;

/** Default data root: ~/.markartland (overridable for tests / Electron userData). */
export function defaultDataDir(): string {
  return process.env.MARKARTLAND_DATA_DIR ?? join(homedir(), ".markartland");
}

export function createDb(dbPath?: string) {
  const path = dbPath ?? join(defaultDataDir(), "markartland.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  return db;
}
