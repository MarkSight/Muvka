/**
 * 项目包写入器（D-1112 第 6 步）：把已重映射的 `include` 表行插进导入项目壳所在的库。
 *
 * 数据通道：导入编排在一个同步事务里调用 `writeImportedRows(tx, ...)`，行来自 `remap.ts` 的 `remapRow`；
 * `projects` 行不插入，创作字段经 `projectCommands.applyImportedProjectFields` 还原到项目壳（`projects` 行的写入口仍是该命令 owner）。
 * 不变量：本模块不开事务、不做 I/O，延迟外键（`PRAGMA defer_foreign_keys`）由调用方在事务开头打开；
 * 项目壳的 `id / userId / deletedAt / purgeMediaKinds / importState` 永不被切片覆盖；
 * 会话类表（`agentSessions` / `agentContextPins` / `agentDecisionCandidates`）与 `approvalEvents`
 * 等任何非 `include` 表只要带行就整体拒绝——它们只经会话复制契约写入或根本不复制。
 * 边界：切片里有而当前 schema 没有的列丢弃并返回（`droppedColumns`，形如 `表.列`），不静默吞掉。
 * 本文件是 `ownership.ts` 登记的 `archive` 例外写入者，也是全库唯一的这类写入口。
 */
import * as dbSchema from "@muvka/db";
import type { DbTransaction } from "@muvka/db";
import { getTableColumns } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  type ImportedProjectFields,
  applyImportedProjectFields,
} from "../dataObjects/projectCommands";
import { PROJECT_DATA_MAP } from "./registry";
import type { SliceRow } from "./slice";

/** 每次 insert 的行数；SQLite 单语句变量数有上限，宽表用小批次。 */
const INSERT_BATCH_ROWS = 50;

/** 项目壳上不从切片覆盖的列。 */
const SHELL_PROTECTED_COLUMNS = new Set([
  "id",
  "userId",
  "deletedAt",
  "purgeMediaKinds",
  "importState",
]);

/** 写入结果。 */
export interface ImportWriteResult {
  /** 每张表实际插入的行数（`projects` 是更新项目壳，不计入）。 */
  inserted: Record<string, number>;
  /** 被丢弃的切片列，形如 `assets.legacyColumn`，已去重。 */
  droppedColumns: string[];
}

function tableOf(name: string): SQLiteTable {
  const table = (dbSchema as unknown as Record<string, unknown>)[name];
  if (!table) throw new Error(`project_data_map_unknown_table:${name}`);
  return table as SQLiteTable;
}

/** 只保留当前 schema 有的列；被丢弃的列写进 `dropped`。 */
function keepKnownColumns(
  table: string,
  row: SliceRow,
  known: ReadonlySet<string>,
  dropped: Set<string>,
): SliceRow {
  const out: SliceRow = {};
  for (const [column, value] of Object.entries(row)) {
    if (known.has(column)) out[column] = value;
    else dropped.add(`${table}.${column}`);
  }
  return out;
}

/**
 * 在调用方事务内按数据地图顺序写入全部 `include` 表行。
 * 非 `include` 表带行时先于任何写入整体抛 `import_writer_forbidden_table:<表名>`。
 */
export function writeImportedRows(
  tx: DbTransaction,
  input: {
    shellProjectId: string;
    rowsByTable: ReadonlyMap<string, readonly SliceRow[]>;
  },
): ImportWriteResult {
  for (const [table, rows] of input.rowsByTable) {
    if (rows.length > 0 && PROJECT_DATA_MAP[table]?.mode !== "include") {
      throw new Error(`import_writer_forbidden_table:${table}`);
    }
  }
  const inserted: Record<string, number> = {};
  const dropped = new Set<string>();
  for (const [name, policy] of Object.entries(PROJECT_DATA_MAP)) {
    if (policy.mode !== "include") continue;
    const rows = input.rowsByTable.get(name);
    if (!rows || rows.length === 0) continue;
    const table = tableOf(name);
    const known = new Set(Object.keys(getTableColumns(table)));
    if (name === "projects") {
      const shell = keepKnownColumns(name, rows[0] as SliceRow, known, dropped);
      for (const column of SHELL_PROTECTED_COLUMNS) delete shell[column];
      applyImportedProjectFields(tx, input.shellProjectId, shell as ImportedProjectFields);
      continue;
    }
    for (let i = 0; i < rows.length; i += INSERT_BATCH_ROWS) {
      const batch = rows
        .slice(i, i + INSERT_BATCH_ROWS)
        .map((row) => keepKnownColumns(name, row, known, dropped));
      tx.insert(table)
        .values(batch as never)
        .run();
    }
    inserted[name] = rows.length;
  }
  return { inserted, droppedColumns: [...dropped] };
}
