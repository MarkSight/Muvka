/**
 * 数据库连接的唯一入口：打开 better-sqlite3 连接、设好 pragma 再交给 drizzle。
 *
 * 默认库文件位置由 `dataRoot()` 决定（见 `dataRoot.ts`，此处不重复默认路径）。
 * 每个连接都是独立的：`foreign_keys`、`busy_timeout` 等是连接级 pragma，不会随库文件保存。
 */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { dataRoot } from "./dataRoot.js";
import * as schema from "./schema.js";

/** 应用里到处使用的 db 类型（drizzle 实例 + better-sqlite3 客户端）。 */
export type MarkArtLandDb = ReturnType<typeof createDb>;
/** 事务回调收到的 tx 类型；写多表操作用它保证原子性。 */
export type DbTransaction = Parameters<Parameters<MarkArtLandDb["transaction"]>[0]>[0];

/**
 * 打开一个 SQLite 连接。
 *
 * `dbPath` 省略时用 Data Root 下的库文件；传 `":memory:"` 得到仅供测试用的内存库，
 * 此时跳过建目录与改权限。目录按 0700 创建，非 Windows 平台再把库文件改成 0600——
 * Windows 不接受 POSIX 权限位，调用被跳过的分支就是为此。
 */
export function createDb(dbPath?: string) {
  const path = dbPath ?? join(dataRoot(), "markartland.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = new Database(path);
  if (path !== ":memory:" && process.platform !== "win32") chmodSync(path, 0o600);
  // WAL 让读写并发、崩溃后自动恢复；SQLite 默认关闭外键检查，必须逐连接打开。
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  // WAL 下 NORMAL 是官方推荐的安全档：崩溃一致，只有极端断电才可能丢最后一次 checkpoint。
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("cache_size = -8000"); // 负值单位 KiB，即 8 MB 页缓存（默认约 2 MB）
  sqlite.pragma("mmap_size = 67108864"); // 64 MB 内存映射 IO
  sqlite.pragma("temp_store = MEMORY"); // 临时表与排序放内存
  sqlite.pragma("busy_timeout = 5000"); // 库被锁时最多等 5 s 再报 SQLITE_BUSY
  const db = drizzle(sqlite, { schema });
  return db;
}
