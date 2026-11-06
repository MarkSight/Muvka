/**
 * 项目切片：按数据地图把一个项目的行读出来，写进内存切片库（项目包里的 `project.db`）。
 *
 * 数据通道：`PROJECT_DATA_MAP` 的 `include` 与 `session_copy` 表 → 本项目的行 → `createSliceDb()` 的同名表。
 * 范围：`exclude` 与 `global` 表（任务、账本、审批凭证、provider 与密钥相关、全局媒体版本）一行不读，
 * 所以切片库里这些表只有结构、没有行；包内无密钥由 `exportArchive.ts` 的最终扫描再兜底一次。
 * 隔离：每张表只按 `projectId` 取（`projects` 按主键）；`projects.userId` 与其他 `owner_user` 列写哨兵
 * `ARCHIVE_USER_SENTINEL`，导入端换成目标用户。
 * 一致性：调用方应在同一个读事务里调用 `readProjectRows`，切片才是同一时刻的快照。
 */
import * as dbSchema from "@muvka/db";
import type { MuvkaDb } from "@muvka/db";
import { eq } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { PROJECT_DATA_MAP } from "./registry";

/** 切片库里替代真实用户 id 的哨兵值（D-1109）。 */
export const ARCHIVE_USER_SENTINEL = "archive";

/** 一行：键是 drizzle 属性名。 */
export type SliceRow = Record<string, unknown>;

/** 每次 insert 的行数；SQLite 单语句变量数有上限，宽表用小批次。 */
const INSERT_BATCH_ROWS = 50;

type ScopedTable = SQLiteTable & {
  projectId: Parameters<typeof eq>[0];
  id: Parameters<typeof eq>[0];
};

function tableOf(name: string): ScopedTable {
  const table = (dbSchema as unknown as Record<string, unknown>)[name];
  if (!table) throw new Error(`project_data_map_unknown_table:${name}`);
  return table as ScopedTable;
}

/** 进切片的表名（`include` 与 `session_copy`），保持数据地图顺序。 */
export function sliceTableNames(): string[] {
  return Object.entries(PROJECT_DATA_MAP)
    .filter(([, policy]) => policy.mode === "include" || policy.mode === "session_copy")
    .map(([name]) => name);
}

/** 读出本项目在每张切片表里的行；只读，不改库。 */
export function readProjectRows(db: MuvkaDb, projectId: string): Map<string, SliceRow[]> {
  const out = new Map<string, SliceRow[]>();
  for (const name of sliceTableNames()) {
    const table = tableOf(name);
    const scope = name === "projects" ? table.id : table.projectId;
    if (!scope) throw new Error(`project_data_map_table_without_project_scope:${name}`);
    out.set(name, db.select().from(table).where(eq(scope, projectId)).all() as SliceRow[]);
  }
  return out;
}

/** 把行写进新的切片库，返回库句柄（调用方用 `serializeDb` 取字节后应关闭它）。 */
export function writeSliceDb(rowsByTable: ReadonlyMap<string, readonly SliceRow[]>): MuvkaDb {
  const sliceDb = dbSchema.createSliceDb();
  for (const [name, rows] of rowsByTable) {
    if (rows.length === 0) continue;
    const policy = PROJECT_DATA_MAP[name];
    const ownerColumns =
      policy?.mode === "include"
        ? Object.entries(policy.columns)
            .filter(([, role]) => role === "owner_user")
            .map(([column]) => column)
        : [];
    const table = tableOf(name);
    for (let i = 0; i < rows.length; i += INSERT_BATCH_ROWS) {
      const batch = rows.slice(i, i + INSERT_BATCH_ROWS).map((row) => {
        const copy: SliceRow = { ...row };
        for (const column of ownerColumns) copy[column] = ARCHIVE_USER_SENTINEL;
        return copy;
      });
      sliceDb
        .insert(table)
        .values(batch as never)
        .run();
    }
  }
  return sliceDb;
}
