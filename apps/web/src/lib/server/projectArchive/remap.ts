/**
 * 项目包行重映射（D-1112 第 4～5 步）：把切片库里的行变换成可写进导入项目壳的行。
 *
 * 数据通道：`readProjectRows` / 切片库读出的行 → `buildArchiveIdMap` 生成旧→新主键映射 →
 * `remapRow` 按 `registry.ts` 的列角色逐列改写 → 交给 `importWriter.ts` 在导入事务内插入。
 * 不变量：全部是纯函数，不碰数据库、不读文件；媒体映射（`refMap` / `versionMap`）由媒体登记产出后传入；
 * 行键是 drizzle 属性名（camelCase）。
 * 边界：只处理 `include` 表；`session_copy` 表的会话行由会话复制契约写入，这里只为会话预生成新 id；
 * 指纹类列（`inputFingerprint` 等）按 `plain` 原样复制，导入后判为过期属预期。
 * 设计来源：docs/designs/2026-11-05-画布与项目归档.md（D-1112）。
 */
import * as dbSchema from "@muvka/db";
import { normalizeStoredRef } from "@muvka/db";
import { newId } from "@muvka/shared";
import { getTableColumns } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { type ColumnRole, PROJECT_DATA_MAP } from "./registry";
import type { SliceRow } from "./slice";

/** 文本词元替换只对不短于它的旧 id 生效，防误伤短词；短旧 id 只经结构化列重写。 */
export const ARCHIVE_TEXT_ID_MIN_LENGTH = 12;

/** 旧主键里没有 `_` 时使用的新 id 前缀。 */
export const ARCHIVE_FALLBACK_ID_PREFIX = "arc";

/** 在途候选被归一为失败时写进 `errorReason` 的固定原因码。 */
export const ARCHIVE_INFLIGHT_ERROR_REASON = "archive_inflight_not_copied";

/**
 * 在途状态归一时同行的伴随改写：`column` 命中在途值后，再写 `assign` 里**该表实际存在**的列。
 * 候选表的远端 / 恢复列各表不同，所以只在表级声明、不进列角色。
 */
const INFLIGHT_COMPANIONS: Readonly<
  Record<string, { column: string; assign: Readonly<Record<string, unknown>> }>
> = {
  videoCandidates: {
    column: "state",
    assign: {
      errorReason: ARCHIVE_INFLIGHT_ERROR_REASON,
      recoveryState: "ignored",
      remoteJobId: null,
      remoteProviderId: null,
    },
  },
  mediaCandidates: {
    column: "state",
    assign: { errorReason: ARCHIVE_INFLIGHT_ERROR_REASON },
  },
};

/** 一条改写报告项。 */
export interface RemapReportEntry {
  table: string;
  column: string;
  value: string;
}

/** 重映射过程中收集的异常，进导入报告。 */
export interface RemapReport {
  /** 引用列的值不在 id / 媒体映射里（保留原值）。 */
  unresolved: RemapReportEntry[];
  /** 媒体版本外键在版本映射里缺失（已置空）。 */
  missingVersions: RemapReportEntry[];
  /** 全局引用在目标库不存在（已置空）。 */
  clearedGlobals: RemapReportEntry[];
}

/** 重映射上下文。 */
export interface RemapContext {
  /** 新项目（导入项目壳）id。 */
  projectId: string;
  /** 目标用户。 */
  ownerUserId: string;
  /** 旧主键 → 新主键。 */
  idMap: ReadonlyMap<string, string>;
  /** 旧 data ref → 新 data ref。 */
  refMap: ReadonlyMap<string, string>;
  /** 旧媒体版本 id → 新媒体版本 id。 */
  versionMap: ReadonlyMap<string, string>;
  /** 目标库里全局表是否存在该行。 */
  globalExists: (table: string, id: string) => boolean;
  /** 字符串内容重写（同时作为会话复制契约的 `rewrite.text` 钩子）。 */
  rewrite: (value: string) => string;
  report: RemapReport;
}

/** 建上下文：内容重写函数与空报告由这里统一构造。 */
export function createRemapContext(options: {
  projectId: string;
  ownerUserId: string;
  idMap: ReadonlyMap<string, string>;
  refMap: ReadonlyMap<string, string>;
  versionMap: ReadonlyMap<string, string>;
  globalExists: (table: string, id: string) => boolean;
}): RemapContext {
  return {
    ...options,
    rewrite: createContentRewriter({ idMap: options.idMap, refMap: options.refMap }),
    report: { unresolved: [], missingVersions: [], clearedGlobals: [] },
  };
}

function tableOf(name: string): SQLiteTable {
  const table = (dbSchema as unknown as Record<string, unknown>)[name];
  if (!table) throw new Error(`project_data_map_unknown_table:${name}`);
  return table as SQLiteTable;
}

function newIdWithPrefix(oldId: string): string {
  const cut = oldId.indexOf("_");
  const prefix = cut > 0 ? oldId.slice(0, cut) : ARCHIVE_FALLBACK_ID_PREFIX;
  return newId(prefix);
}

/**
 * 为切片里每个 `include` 表行主键生成新 id（前缀沿用旧主键首个 `_` 之前的部分），
 * 并为每个会话行预生成 `ses_` 新 id（作为会话复制契约的目标会话 id）。
 * 钉与决策候选的主键由会话复制契约自行生成，不进映射；没有 `pk` 列的表（联合主键）跳过。
 * 给出 `shellProjectId` 时，旧项目 id 映射到项目壳 id，文本里残留的旧项目 id 也随之改写。
 */
export function buildArchiveIdMap(
  rowsByTable: ReadonlyMap<string, readonly SliceRow[]>,
  shellProjectId?: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [table, rows] of rowsByTable) {
    const policy = PROJECT_DATA_MAP[table];
    if (table === "agentSessions") {
      for (const row of rows) {
        if (typeof row.id === "string") map.set(row.id, newId("ses"));
      }
      continue;
    }
    if (policy?.mode !== "include") continue;
    const pk = Object.entries(policy.columns).find(([, role]) => role === "pk")?.[0];
    if (!pk) continue;
    for (const row of rows) {
      const old = row[pk];
      if (typeof old !== "string" || old === "") continue;
      if (table === "projects" && shellProjectId) map.set(old, shellProjectId);
      else map.set(old, newIdWithPrefix(old));
    }
  }
  return map;
}

/** 把一个存储值按「归一后」和「原样」两种写法去 `refMap` 里找新 ref。 */
function lookupRef(value: string, refMap: ReadonlyMap<string, string>): string | undefined {
  const direct = refMap.get(value);
  if (direct !== undefined) return direct;
  // 路径值不会含空白与超长内容；排除普通文本，避免对每个字符串叶子都做路径归一。
  if (value.length > 512 || /\s/.test(value)) return undefined;
  try {
    const normalized = normalizeStoredRef(value);
    return normalized ? refMap.get(normalized) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 字符串内容重写：整值等于旧 data ref 时换成新 ref；否则按 `[A-Za-z0-9_-]+` 切词元，
 * 命中 `idMap` 且旧 id 长度 ≥ `ARCHIVE_TEXT_ID_MIN_LENGTH` 的词元替换，其余字符原样保留。
 */
export function createContentRewriter(options: {
  idMap: ReadonlyMap<string, string>;
  refMap: ReadonlyMap<string, string>;
}): (value: string) => string {
  const { idMap, refMap } = options;
  return (value) => {
    if (value === "") return value;
    if (refMap.size > 0) {
      const ref = lookupRef(value, refMap);
      if (ref !== undefined) return ref;
    }
    if (idMap.size === 0) return value;
    return value.replace(/[A-Za-z0-9_-]+/g, (token) => {
      if (token.length < ARCHIVE_TEXT_ID_MIN_LENGTH) return token;
      return idMap.get(token) ?? token;
    });
  };
}

/** JSON 深度遍历：对象键与字符串叶子都过重写函数（覆盖 `as:<id>` 键与以媒体路径为键的对象）。 */
export function remapJson(value: unknown, rewrite: (value: string) => string): unknown {
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((item) => remapJson(item, rewrite));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[rewrite(key)] = remapJson(item, rewrite);
    return out;
  }
  return value;
}

function report(
  ctx: RemapContext,
  list: keyof RemapReport,
  table: string,
  column: string,
  value: string,
): void {
  ctx.report[list].push({ table, column, value });
}

/** 把 id 值（字符串或字符串数组）映射成新 id；映射外保留原值并报告。 */
function mapIdValue(value: unknown, ctx: RemapContext, table: string, column: string): unknown {
  if (typeof value === "string") {
    if (value === "") return value;
    const next = ctx.idMap.get(value);
    if (next !== undefined) return next;
    report(ctx, "unresolved", table, column, value);
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => mapIdValue(item, ctx, table, column));
  return value;
}

function isRemote(value: string): boolean {
  return /^(https?:|data:|blob:)/i.test(value);
}

function mapMediaValue(value: unknown, ctx: RemapContext, table: string, column: string): unknown {
  if (typeof value === "string") {
    if (value === "" || isRemote(value)) return value;
    const next = lookupRef(value, ctx.refMap);
    if (next !== undefined) return next;
    report(ctx, "unresolved", table, column, value);
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => mapMediaValue(item, ctx, table, column));
  return value;
}

/** 列默认值；无默认的列置 null。 */
function resetValue(table: string, column: string): unknown {
  const col = getTableColumns(tableOf(table))[column];
  if (!col) return null;
  if (col.default !== undefined) return structuredClone(col.default);
  if (col.defaultFn) return col.defaultFn();
  return null;
}

/** 未声明列：字符串走内容重写，对象 / 数组走 JSON 深度重写，其余原样。 */
function rewriteUndeclared(value: unknown, ctx: RemapContext): unknown {
  if (typeof value === "string") return ctx.rewrite(value);
  if (value && typeof value === "object") return remapJson(value, ctx.rewrite);
  return value;
}

function remapColumn(
  table: string,
  column: string,
  role: ColumnRole,
  row: SliceRow,
  ctx: RemapContext,
): unknown {
  const value = row[column];
  if (role === "pk") {
    if (typeof value !== "string") return value;
    return ctx.idMap.get(value) ?? value;
  }
  if (role === "project") return ctx.projectId;
  if (role === "owner_user") return ctx.ownerUserId;
  if (role === "ref_excluded" || role === "billing_ref") return null;
  if (role === "plain") return value;
  if (role === "reset") return resetValue(table, column);
  if (role === "media_version") {
    if (typeof value !== "string" || value === "") return value ?? null;
    const next = ctx.versionMap.get(value);
    if (next !== undefined) return next;
    report(ctx, "missingVersions", table, column, value);
    return null;
  }
  if ("ref" in role) return mapIdValue(value, ctx, table, column);
  if ("refGlobal" in role) {
    if (typeof value !== "string" || value === "") return value ?? null;
    const mapped = ctx.idMap.get(value);
    if (mapped !== undefined) return mapped;
    if (ctx.globalExists(role.refGlobal, value)) return value;
    report(ctx, "clearedGlobals", table, column, value);
    return null;
  }
  if ("mediaRef" in role) return mapMediaValue(value, ctx, table, column);
  // runState
  if (typeof value === "string" && role.runState.inflight.includes(value)) return role.runState.to;
  return value;
}

/**
 * 按列角色重映射一行；返回新行对象，不改入参。
 * 只改行里实际出现的列；在途状态命中时按 `INFLIGHT_COMPANIONS` 追加同行伴随改写。
 */
export function remapRow(table: string, row: SliceRow, ctx: RemapContext): SliceRow {
  const policy = PROJECT_DATA_MAP[table];
  if (policy?.mode !== "include") throw new Error(`project_archive_remap_not_include:${table}`);
  const out: SliceRow = {};
  let inflightHit = false;
  const companion = INFLIGHT_COMPANIONS[table];
  for (const [column, value] of Object.entries(row)) {
    const role = policy.columns[column];
    if (role === undefined) {
      out[column] = rewriteUndeclared(value, ctx);
      continue;
    }
    out[column] = remapColumn(table, column, role, row, ctx);
    if (
      companion?.column === column &&
      typeof role === "object" &&
      "runState" in role &&
      out[column] !== value
    ) {
      inflightHit = true;
    }
  }
  if (companion && inflightHit) {
    const real = getTableColumns(tableOf(table));
    for (const [column, value] of Object.entries(companion.assign)) {
      if (column in real) out[column] = value;
    }
  }
  return out;
}
