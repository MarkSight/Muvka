/**
 * 数据库连接的唯一入口：打开 better-sqlite3 连接、设好 pragma 再交给 drizzle。
 *
 * 默认库文件位置由 `dataRoot()` 决定（见 `dataRoot.ts`，此处不重复默认路径）。
 * 每个连接都是独立的：`foreign_keys`、`busy_timeout` 等是连接级 pragma，不会随库文件保存。
 */
import { chmodSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { dataRoot } from "./dataRoot.js";
import * as schema from "./schema.js";

/** 改名前的库文件名；只用于启动时把旧库并到新名字。 */
const LEGACY_DB_FILE = "markartland.sqlite";
/** 新库文件名；Data Root 下的正式库只认这个名字。 */
const DB_FILE = "muvka.sqlite";

/**
 * 把旧名库文件（含 WAL / SHM 边车）改成新名，返回最终使用的路径。
 *
 * 只在正式库路径上做，显式传入 `dbPath` 的调用方自己负责文件名。新文件已存在时保留新文件；
 * 改名失败就把已经改过去的部分回滚，继续用旧文件，绝不新建一个空库冒充用户数据。
 */
function migrateLegacyDbFile(path: string): string {
  if (existsSync(path)) return path;
  const legacy = join(dirname(path), LEGACY_DB_FILE);
  if (!existsSync(legacy)) return path;
  const suffixes = ["-wal", "-shm", ""];
  const moved: string[] = [];
  try {
    for (const suffix of suffixes) {
      if (!existsSync(`${legacy}${suffix}`)) continue;
      renameSync(`${legacy}${suffix}`, `${path}${suffix}`);
      moved.push(suffix);
    }
    return path;
  } catch {
    for (const suffix of moved) {
      try {
        renameSync(`${path}${suffix}`, `${legacy}${suffix}`);
      } catch {}
    }
    return legacy;
  }
}

/** 应用里到处使用的 db 类型（drizzle 实例 + better-sqlite3 客户端）。 */
export type MuvkaDb = ReturnType<typeof createDb>;
/** 事务回调收到的 tx 类型；写多表操作用它保证原子性。 */
export type DbTransaction = Parameters<Parameters<MuvkaDb["transaction"]>[0]>[0];

/**
 * 打开一个 SQLite 连接。
 *
 * `dbPath` 省略时用 Data Root 下的库文件；传 `":memory:"` 得到仅供测试用的内存库，
 * 此时跳过建目录与改权限。目录按 0700 创建，非 Windows 平台再把库文件改成 0600——
 * Windows 不接受 POSIX 权限位，调用被跳过的分支就是为此。
 */
export function createDb(dbPath?: string) {
  const path = dbPath ?? migrateLegacyDbFile(join(dataRoot(), DB_FILE));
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
