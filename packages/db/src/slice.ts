/**
 * 项目切片库：项目包导出 / 导入与克隆用的内存库，以及迁移日志的版本读取。
 *
 * 版本裁定：行数据的结构由迁移链唯一决定，所以包的 schema 版本就是导出端迁移日志的最新条目
 * （`readSchemaJournalHead`），不另设人工维护的版本号。切片本身是一份完整结构的库映像，
 * 旧包升级就是对它再跑 `runMigrations`，不写按包版本分支的运行期兼容代码
 * （docs/designs/2026-11-05-画布与项目归档.md D-1109）。
 *
 * 切片库一律关闭外键检查：它只装一个项目的行，`projects.userId` 写哨兵 `"archive"`，
 * 引用的用户行并不存在；导入端重映射 id 时也不要求中间状态满足外键。
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type MuvkaDb, createDb } from "./client.js";
import { defaultMigrationsFolder, readMigrationJournal, runMigrations } from "./migrate.js";
import * as schema from "./schema.js";

/** 迁移日志最新条目；目录缺失或日志为空时抛错——没有结构版本就不能导出 / 导入。 */
export function readSchemaJournalHead(migrationsFolder?: string): { idx: number; tag: string } {
  const entries = readMigrationJournal(migrationsFolder ?? defaultMigrationsFolder());
  let head: { idx: number; tag: string } | undefined;
  for (const entry of entries) {
    if (!head || entry.idx > head.idx) head = entry;
  }
  if (!head) throw new Error("Migration journal has no entries");
  return { idx: head.idx, tag: head.tag };
}

/** 新建内存切片库：跑完迁移再关外键检查。`migrationsFolder` 只给测试构造旧结构切片用。 */
export function createSliceDb(migrationsFolder?: string): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.$client.pragma("foreign_keys = OFF");
  return db;
}

/** 把切片库序列化成数据库文件映像（项目包里的 `project.db`）。 */
export function serializeDb(db: MuvkaDb): Uint8Array {
  // apps/web 有一份精简的 better-sqlite3 类型声明，不含 `serialize`；这里按运行时能力窄化，两边都能过类型检查。
  const image = (db.$client as unknown as { serialize(): Buffer }).serialize();
  return new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
}

/** 从数据库文件映像打开内存切片库（关外键检查）；结构落后时由调用方再跑 `runMigrations` 升级。 */
export function openSerializedDb(bytes: Uint8Array): MuvkaDb {
  const OpenImage = Database as unknown as new (image: Buffer) => InstanceType<typeof Database>;
  const sqlite = new OpenImage(Buffer.from(bytes));
  sqlite.pragma("foreign_keys = OFF");
  return drizzle(sqlite, { schema });
}
