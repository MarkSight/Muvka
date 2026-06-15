import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { dataRoot } from "./dataRoot.js";
import * as schema from "./schema.js";

export type MarkArtLandDb = ReturnType<typeof createDb>;

export function createDb(dbPath?: string) {
  const path = dbPath ?? join(dataRoot(), "markartland.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  return db;
}
