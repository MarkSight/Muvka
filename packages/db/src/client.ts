import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { dataRoot } from "./dataRoot.js";
import * as schema from "./schema.js";

export type MarkArtLandDb = ReturnType<typeof createDb>;
export type DbTransaction = Parameters<Parameters<MarkArtLandDb["transaction"]>[0]>[0];

export function createDb(dbPath?: string) {
  const path = dbPath ?? join(dataRoot(), "markartland.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = new Database(path);
  if (path !== ":memory:" && process.platform !== "win32") chmodSync(path, 0o600);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  // Performance pragmas — WAL + NORMAL is the SQLite-recommended safe combo:
  // crash-consistent, only an extreme power loss could miss the last checkpoint.
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("cache_size = -8000"); // 8 MB page cache (default ~2 MB)
  sqlite.pragma("mmap_size = 67108864"); // 64 MB memory-mapped IO
  sqlite.pragma("temp_store = MEMORY"); // temp tables/sorts in RAM
  sqlite.pragma("busy_timeout = 5000"); // wait up to 5 s on a locked db
  const db = drizzle(sqlite, { schema });
  return db;
}
