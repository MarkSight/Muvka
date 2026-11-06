/**
 * 项目包导出：把一个项目规划成「清单 + 切片库 + 媒体 + 会话归档块」的条目列表（D-1109、D-1110）。
 *
 * 数据通道：数据地图（`registry.ts`）→ 同一读事务读出本项目的行 → 切片库字节（`slice.ts`）；
 * 媒体引用 = 数据地图的媒体列 + 媒体版本列对应版本 + 项目作用域成员关系 + 文本 / JSON 列里整值等于
 * data ref 的叶子字符串 → 经 `resolveLocalMedia`（项目媒体闸门）解析成宿主文件并按宿主路径去重 →
 * 条目列表（清单第一条）→ 路由流式写出。
 * 边界：只读库与本地文件，不写库、不落临时文件；媒体只 stat 不读字节（预览与下载共用同一份计划）。
 * 安全：包内无密钥——全局表与账本邻域表一行不读；最后对内存条目（清单、切片库、归档块）做密钥扫描，
 * 命中即拒绝导出（`archive_secret_detected`）。媒体文件是用户内容，不逐字节扫描。
 * 上限：条目字节之和与条目数超过 `PROJECT_ARCHIVE_MAX_*` 时计划标 `overLimit`，由路由决定 409。
 */
import { basename, extname } from "node:path";
import * as dbSchema from "@muvka/db";
import {
  type MuvkaDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  normalizeStoredRef,
  projects,
  readSchemaJournalHead,
  serializeDb,
} from "@muvka/db";
import { and, eq, inArray } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { readAgentArchiveChunkForCopy } from "../agentArchive";
import { getActiveAgentSessionId } from "../agentConversations";
import { resolveLocalMedia } from "../localMediaResolve";
import { allowedMediaRoots } from "../storage";
import { type ZipEntry, sanitizeZipEntryName } from "../zipArchive";
import {
  PROJECT_ARCHIVE_DB_ENTRY,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_FORMAT_VERSION,
  PROJECT_ARCHIVE_MANIFEST_ENTRY,
  PROJECT_ARCHIVE_MAX_BYTES,
  PROJECT_ARCHIVE_MAX_ENTRIES,
  type ProjectArchiveManifest,
} from "./manifest";
import { PROJECT_DATA_MAP, projectMediaRefColumns } from "./registry";
import { type SliceRow, readProjectRows, writeSliceDb } from "./slice";

type MediaKind = "image" | "video" | "audio";

/** 扩展名 → MIME；覆盖 `matchesDeclaredMediaType` 认得的容器，其余按 `application/octet-stream`。 */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

/** 叶子字符串可能是 data ref 的最长长度；更长的一定是正文。 */
const LEAF_REF_MAX_LENGTH = 512;

/** 密钥扫描的字面量：凭证引用前缀与密钥文件名（`secrets.ts` 的历史文件名）。 */
const SECRET_LITERALS = ["secret://", "provider-secrets"] as const;

/** 切片库里必须没有任何行的表：账号、凭证、provider、账本与审批凭证相关。 */
const MUST_BE_EMPTY_TABLES = [
  "users",
  "authSessions",
  "settings",
  "providerConfigs",
  "personalProviderDefinitions",
  "providerFileReferences",
  "providerSkillReferences",
  "modelBindings",
  "approvalEvents",
  "usageRecords",
  "tasks",
] as const;

/** 导出失败的稳定错误码，路由按码映射状态。 */
export class ProjectArchiveError extends Error {
  readonly code: "project_not_found" | "archive_secret_detected";
  constructor(code: ProjectArchiveError["code"], detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ProjectArchiveError";
    this.code = code;
  }
}

/** 导出预览（D-1110）：只统计，不含字节。 */
export interface ProjectArchivePreview {
  tables: Record<string, number>;
  media: { count: number; bytes: number; missing: number };
  chunks: number;
  limits: { maxBytes: number; maxEntries: number };
  overLimit: boolean;
}

/** 导出计划：条目列表（清单第一条）加预览与总量。 */
export interface ProjectArchivePlan {
  manifest: ProjectArchiveManifest;
  entries: ZipEntry[];
  preview: ProjectArchivePreview;
  /** 全部条目字节之和，单位 bytes。 */
  totalBytes: number;
  /** 建议的下载文件名：`<项目名>-<yyyyMMdd>.muvka.zip`。 */
  fileName: string;
}

interface MediaAccumulator {
  path: string;
  size: number;
  mtimeMs: number;
  refs: Set<string>;
  versionIds: Set<string>;
  kind: MediaKind | null;
  mediaType: string | null;
  meta: NonNullable<ProjectArchiveManifest["media"][number]["meta"]>;
}

function isRemote(ref: string): boolean {
  return /^(https?:|data:|blob:)/i.test(ref);
}

function kindOfMime(mime: string): MediaKind | null {
  const head = mime.split("/")[0];
  return head === "image" || head === "video" || head === "audio" ? head : null;
}

/** 归一 data ref；越界路径（抛错）原样保留，让它走「缺失」而不是中断导出。 */
function safeRef(value: string): string {
  try {
    return normalizeStoredRef(value) ?? value;
  } catch {
    return value;
  }
}

/** 遍历行里全部叶子字符串（JSON 列已是对象 / 数组）。 */
function* leafStrings(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* leafStrings(item);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) yield* leafStrings(item);
  }
}

/** 叶子字符串形似 data ref：短、无空白、含目录分隔与扩展名、不是远端地址。 */
function looksLikeRef(value: string): boolean {
  return (
    value.length <= LEAF_REF_MAX_LENGTH &&
    !/\s/.test(value) &&
    /[\\/]/.test(value) &&
    /\.[A-Za-z0-9]{2,5}$/.test(value) &&
    !isRemote(value)
  );
}

/**
 * 规划一个项目的导出。项目不存在抛 `project_not_found`。
 * 数据库读取同步发生在一个读事务里；之后只剩读会话归档块（小文件）的异步等待。
 */
export async function planProjectArchive(
  db: MuvkaDb,
  projectId: string,
  options: { now?: number; appVersion?: string } = {},
): Promise<ProjectArchivePlan> {
  const roots = allowedMediaRoots(db);
  const journal = readSchemaJournalHead();

  const snapshot = db.transaction((tx) => {
    const project = tx.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project) throw new ProjectArchiveError("project_not_found");
    const rows = readProjectRows(db, projectId);
    const columnRefs = collectColumnRefs(rows);
    const versionIds = new Set<string>(columnRefs.versionIds);
    const scope = tx
      .select()
      .from(creationScopes)
      .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
      .get();
    const memberships = scope
      ? tx
          .select()
          .from(mediaAssetMemberships)
          .where(
            and(
              eq(mediaAssetMemberships.scopeId, scope.id),
              eq(mediaAssetMemberships.state, "active"),
            ),
          )
          .all()
      : [];
    for (const membership of memberships) versionIds.add(membership.mediaVersionId);
    const versions =
      versionIds.size === 0
        ? []
        : tx
            .select()
            .from(mediaAssetVersions)
            .where(inArray(mediaAssetVersions.id, [...versionIds]))
            .all();
    return {
      project,
      rows,
      columnRefs: columnRefs.refs,
      versions,
      memberships,
      activeSessionId: getActiveAgentSessionId(projectId),
    };
  });

  const media = new Map<string, MediaAccumulator>();
  const missing = new Set<string>();
  const resolveCache = new Map<string, ReturnType<typeof resolveLocalMedia>>();
  const resolve = (ref: string) => {
    if (!resolveCache.has(ref)) resolveCache.set(ref, resolveLocalMedia(ref, roots, projectId));
    return resolveCache.get(ref) ?? null;
  };
  const register = (
    ref: string,
    hint: { kind?: MediaKind | null; versionId?: string; mediaType?: string },
  ): MediaAccumulator | null => {
    const resolved = resolve(ref);
    if (!resolved) return null;
    let entry = media.get(resolved.path);
    if (!entry) {
      entry = {
        path: resolved.path,
        size: resolved.size,
        mtimeMs: resolved.mtimeMs,
        refs: new Set(),
        versionIds: new Set(),
        kind: null,
        mediaType: null,
        meta: {},
      };
      media.set(resolved.path, entry);
    }
    entry.refs.add(safeRef(ref));
    if (hint.versionId) entry.versionIds.add(hint.versionId);
    if (hint.kind && !entry.kind) entry.kind = hint.kind;
    if (hint.mediaType && !entry.mediaType) entry.mediaType = hint.mediaType;
    return entry;
  };

  // 1. 数据地图媒体列：解析不到的本地引用记缺失。
  for (const { ref, kind } of snapshot.columnRefs) {
    if (isRemote(ref)) continue;
    if (!register(ref, { kind })) missing.add(safeRef(ref));
  }
  // 2. 媒体版本：带元数据与版本 id。
  for (const version of snapshot.versions) {
    const entry = register(version.dataRef, {
      kind: kindOfMime(version.mediaType) ?? (version.mediaKind as MediaKind),
      versionId: version.id,
      mediaType: version.mediaType,
    });
    if (!entry) {
      if (!isRemote(version.dataRef)) missing.add(safeRef(version.dataRef));
      continue;
    }
    const meta = entry.meta;
    if (version.width != null) meta.width = version.width;
    if (version.height != null) meta.height = version.height;
    if (version.durationMs != null) meta.durationMs = version.durationMs;
    if (version.fps != null) meta.fps = version.fps;
    if (version.audioCodec != null) meta.audioCodec = version.audioCodec;
    if (version.audioSampleRateHz != null) meta.audioSampleRateHz = version.audioSampleRateHz;
    if (version.audioChannels != null) meta.audioChannels = version.audioChannels;
  }
  // 3. 文本 / JSON 列里整值等于 data ref 的叶子（会话附件、provider 文件块也在这里登记）。
  const seenLeaves = new Set<string>();
  for (const rows of snapshot.rows.values()) {
    for (const row of rows) {
      for (const leaf of leafStrings(row)) {
        if (seenLeaves.has(leaf) || !looksLikeRef(leaf)) continue;
        seenLeaves.add(leaf);
        const mime = MIME_BY_EXTENSION[extname(leaf).toLowerCase()];
        if (!mime) continue;
        register(leaf, { kind: kindOfMime(mime), mediaType: mime });
      }
    }
  }

  // 条目与清单：宿主路径排序后编号，保证同一项目两次导出的条目名一致。
  const mediaEntries: ZipEntry[] = [];
  const manifestMedia: ProjectArchiveManifest["media"] = [];
  const ordered = [...media.values()].sort((a, b) => a.path.localeCompare(b.path));
  ordered.forEach((item, index) => {
    const entryName = `media/${index + 1}-${sanitizeZipEntryName(basename(item.path))}`;
    const mediaType =
      item.mediaType ??
      MIME_BY_EXTENSION[extname(item.path).toLowerCase()] ??
      "application/octet-stream";
    const kind = item.kind ?? kindOfMime(mediaType) ?? "image";
    mediaEntries.push({
      name: entryName,
      size: item.size,
      mtimeMs: item.mtimeMs,
      source: { kind: "file", path: item.path },
    });
    manifestMedia.push({
      entry: entryName,
      byteLength: item.size,
      mediaKind: kind,
      mediaType,
      refs: [...item.refs].sort(),
      versionIds: [...item.versionIds].sort(),
      ...(Object.keys(item.meta).length > 0 ? { meta: item.meta } : {}),
    });
  });

  // 会话归档块：小文件，读成内存条目。
  const chunkEntries: ZipEntry[] = [];
  const manifestChunks: ProjectArchiveManifest["chunks"] = [];
  const chunkRefs = new Set<string>();
  for (const row of snapshot.rows.get("agentSessions") ?? []) {
    for (const chunk of (row.chunks as { path?: string }[] | undefined) ?? []) {
      if (chunk.path) chunkRefs.add(chunk.path);
    }
  }
  for (const ref of [...chunkRefs].sort()) {
    const bytes = await readAgentArchiveChunkForCopy(projectId, ref);
    if (!bytes) {
      missing.add(safeRef(ref));
      continue;
    }
    const entryName = `chunks/${manifestChunks.length + 1}-${sanitizeZipEntryName(basename(ref))}`;
    chunkEntries.push({
      name: entryName,
      size: bytes.length,
      source: { kind: "bytes", bytes: new Uint8Array(bytes) },
    });
    manifestChunks.push({ entry: entryName, ref });
  }

  // 切片库。
  const sliceDb = writeSliceDb(snapshot.rows);
  let dbBytes: Uint8Array;
  try {
    dbBytes = serializeDb(sliceDb);
    assertSliceHasNoGlobalRows(sliceDb);
  } finally {
    sliceDb.$client.close();
  }

  const tableCounts: Record<string, number> = {};
  for (const [name, rows] of snapshot.rows) tableCounts[name] = rows.length;
  const exportedAt = options.now ?? Date.now();
  const manifest: ProjectArchiveManifest = {
    format: PROJECT_ARCHIVE_FORMAT,
    formatVersion: PROJECT_ARCHIVE_FORMAT_VERSION,
    schema: { journalIdx: journal.idx, journalTag: journal.tag },
    appVersion: options.appVersion ?? process.env.npm_package_version ?? "unknown",
    exportedAt,
    project: { name: snapshot.project.name, sourceProjectId: projectId },
    tableCounts,
    media: manifestMedia,
    scopeMembers: snapshot.memberships.map((membership) => ({
      versionId: membership.mediaVersionId,
      sourceKind: membership.sourceKind,
      sourceId: membership.sourceId,
    })),
    chunks: manifestChunks,
    activeSessionId: snapshot.activeSessionId,
    missingMedia: [...missing].sort(),
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));

  const memoryEntries: ZipEntry[] = [
    {
      name: PROJECT_ARCHIVE_MANIFEST_ENTRY,
      size: manifestBytes.length,
      mtimeMs: exportedAt,
      source: { kind: "bytes", bytes: manifestBytes },
    },
    {
      name: PROJECT_ARCHIVE_DB_ENTRY,
      size: dbBytes.length,
      mtimeMs: exportedAt,
      source: { kind: "bytes", bytes: dbBytes },
    },
  ];
  assertNoSecretLiterals([...memoryEntries, ...chunkEntries]);

  const entries = [...memoryEntries, ...mediaEntries, ...chunkEntries];
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  const mediaBytes = mediaEntries.reduce((sum, entry) => sum + entry.size, 0);
  return {
    manifest,
    entries,
    totalBytes,
    fileName: `${sanitizeZipEntryName(snapshot.project.name)}-${formatDay(exportedAt)}.muvka.zip`,
    preview: {
      tables: tableCounts,
      media: { count: mediaEntries.length, bytes: mediaBytes, missing: missing.size },
      chunks: chunkEntries.length,
      limits: { maxBytes: PROJECT_ARCHIVE_MAX_BYTES, maxEntries: PROJECT_ARCHIVE_MAX_ENTRIES },
      overLimit:
        totalBytes > PROJECT_ARCHIVE_MAX_BYTES || entries.length > PROJECT_ARCHIVE_MAX_ENTRIES,
    },
  };
}

/** 数据地图媒体列的引用与媒体版本列的版本 id；只读已读出的行，不再碰库。 */
function collectColumnRefs(rows: ReadonlyMap<string, readonly SliceRow[]>): {
  refs: { ref: string; kind: MediaKind }[];
  versionIds: Set<string>;
} {
  const refs: { ref: string; kind: MediaKind }[] = [];
  for (const item of collectMediaRefsFromRegistry(rows)) refs.push(item);
  const versionIds = new Set<string>();
  for (const [table, policy] of Object.entries(PROJECT_DATA_MAP)) {
    if (policy.mode !== "include") continue;
    for (const [column, role] of Object.entries(policy.columns)) {
      if (role !== "media_version") continue;
      for (const row of rows.get(table) ?? []) {
        const value = row[column];
        if (typeof value === "string" && value) versionIds.add(value);
      }
    }
  }
  return { refs, versionIds };
}

/** 复用数据地图的媒体列声明（与彻底删除同一 owner），对已读出的行求值。 */
function collectMediaRefsFromRegistry(
  rows: ReadonlyMap<string, readonly SliceRow[]>,
): { ref: string; kind: MediaKind }[] {
  const out: { ref: string; kind: MediaKind }[] = [];
  for (const { table, column, spec } of projectMediaRefColumns()) {
    for (const row of rows.get(table) ?? []) {
      if (spec.onlyWhen && !spec.onlyWhen.in.includes(String(row[spec.onlyWhen.column]))) continue;
      const kind = resolveKind(spec.kind, row, column);
      if (!kind) continue;
      const value = row[column];
      const values = spec.list ? (Array.isArray(value) ? value : []) : [value];
      for (const item of values) {
        if (typeof item === "string" && item.trim()) out.push({ ref: item.trim(), kind });
      }
    }
  }
  return out;
}

function resolveKind(
  spec: ReturnType<typeof projectMediaRefColumns>[number]["spec"]["kind"],
  row: SliceRow,
  column: string,
): MediaKind | null {
  if (typeof spec === "string") return spec;
  const mapped = spec.map[String(row[spec.byColumn])];
  if (mapped) return mapped;
  if (spec.fallback === "skip") return null;
  if (spec.fallback === "infer_path") {
    const value = row[column];
    const mime =
      typeof value === "string" ? MIME_BY_EXTENSION[extname(value).toLowerCase()] : undefined;
    return (mime ? kindOfMime(mime) : null) ?? "image";
  }
  return spec.fallback;
}

/** 切片库里账号 / 凭证 / provider / 账本 / 审批相关的表必须没有行。 */
function assertSliceHasNoGlobalRows(sliceDb: MuvkaDb): void {
  for (const name of MUST_BE_EMPTY_TABLES) {
    const table = (dbSchema as unknown as Record<string, SQLiteTable>)[name];
    if (!table) throw new Error(`archive_guard_unknown_table:${name}`);
    const count = sliceDb.select({ n: sql<number>`count(*)` }).from(table).get()?.n;
    if (count)
      throw new ProjectArchiveError("archive_secret_detected", `slice table ${name} has rows`);
  }
}

/** 扫描内存条目的字节：命中凭证引用前缀或密钥文件名就拒绝导出。 */
function assertNoSecretLiterals(entries: readonly ZipEntry[]): void {
  for (const entry of entries) {
    if (entry.source.kind !== "bytes") continue;
    const buffer = Buffer.from(entry.source.bytes);
    for (const literal of SECRET_LITERALS) {
      if (buffer.includes(literal)) {
        throw new ProjectArchiveError(
          "archive_secret_detected",
          `${entry.name} contains ${literal}`,
        );
      }
    }
  }
}

function formatDay(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}
