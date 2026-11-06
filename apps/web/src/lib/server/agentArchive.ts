/**
 * 会话归档 chunk 的只读检索与读取。归档正文按 `### user` / `### assistant` / `### tool` 分段存成文件，
 * 本模块把会话的 chunk 元数据（`agentSessions.chunks`）与实际文件对上，供列表、搜索、读取三条路径使用。
 *
 * 数据通道：归档 owner 写 chunk 文件与元数据 → 本模块 → agent recall 上下文。
 * 边界：检索不改库；同一 owner 提供原子归档文件写入，元数据由会话维护。
 * 安全：引用路径必须落在 `projects/<projectId>/chunks/` 内并通过 realpath 复核，防目录穿越与跨项目读取；
 * 大文件按有界 UTF-8 片段读取，宿主绝对路径统一替换成 `[local-path-redacted]`。
 * 不变量：任何失败都不抛给调用方，统一降级为 `availability: "unavailable"` 加原因码。
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isAbsolute, relative, sep, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type MuvkaDb,
  agentSessions,
  dataPath,
  dataRoot,
  normalizeStoredRef,
  resolveDataPath,
  toDataRef,
} from "@muvka/db";
import { and, desc, eq } from "drizzle-orm";

/** 未显式传 limit 时的页大小。 */
const DEFAULT_PAGE_SIZE = 20;
/** 单页上限，防止调用方一次拉走整库归档。 */
const MAX_PAGE_SIZE = 50;
/** 未显式传 maxChars 时返回的正文字符数（按 UTF-16 码元计）。 */
const DEFAULT_READ_CHARS = 12_000;
/** 单次读取的字符数上限。 */
const MAX_READ_CHARS = 24_000;
/** 搜索命中摘要的最大字符数。 */
const MAX_SNIPPET_CHARS = 800;
/** 读盘缓冲区有界；文件总大小不影响可用性，旧大 chunk 同样按页读取。 */
const ARCHIVE_READ_BUFFER_BYTES = 64 * 1024;
/** 宿主绝对路径的替换文本，避免把本机路径带进模型上下文。 */
const LOCAL_PATH_REDACTION = "[local-path-redacted]";

/** 归档不可用的原因码，前端与 recall 上下文据此区分「元数据缺失」和「文件问题」。 */
export type AgentArchiveUnavailableReason =
  | "metadata_missing"
  | "invalid_reference"
  | "project_mismatch"
  | "file_missing"
  | "not_a_file"
  | "file_too_large"
  | "legacy_format"
  | "session_unavailable";

/** 一个 chunk 在会话元数据里的稳定标识，不依赖文件是否还在。 */
export interface AgentArchiveChunkSource {
  /** `${sessionId}:${chunkIndex}`，chunkIndex 是 `chunks` 数组下标。 */
  chunkId: string;
  chunkIndex: number;
  sessionId: string;
  /** 已做本地路径脱敏的会话标题。 */
  sessionTitle: string;
  /** 已脱敏的 chunk 主题文本，元数据缺失时为空串。 */
  topics: string;
  /** 归档时间，epoch 毫秒；元数据缺失时退回会话的 `updatedAt`。 */
  createdAt: number;
}

/** 列表项：元数据加上「文件当前是否可读」的探测结果。 */
export type AgentArchiveChunkMetadata = AgentArchiveChunkSource &
  (
    | { availability: "available" }
    | { availability: "unavailable"; unavailableReason: AgentArchiveUnavailableReason }
  );

/** 搜索命中：在元数据之外带上正文摘要；元数据命中而正文不可读时摘要为空串。 */
export type AgentArchiveSearchMatch = AgentArchiveChunkMetadata & {
  snippet: string;
};

/** 内存分页结果，`nextOffset` 为 null 表示已到末页。 */
export interface AgentArchivePage<T> {
  items: T[];
  offset: number;
  limit: number;
  /** 过滤后的总条数，不是本次返回条数。 */
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
}

/** 单 chunk 读取结果：可用时给正文，不可用时只给原因码，不抛异常。 */
export type AgentArchiveReadResult =
  | (AgentArchiveChunkSource & {
      availability: "available";
      content: string;
      /** 正文超过 maxChars 被截断时为 true，调用方需据此判断内容不完整。 */
      truncated: boolean;
      offsetChars: number;
      nextOffsetChars: number | null;
    })
  | {
      availability: "unavailable";
      sessionId: string;
      chunkIndex: number;
      unavailableReason: AgentArchiveUnavailableReason;
    };

/** 会话 `chunks` 数组里的一项，字段缺失或类型不对时按 null 处理。 */
interface StoredChunk {
  /** data-root 相对引用，形如 `projects/<projectId>/chunks/<file>`。 */
  path: string;
  topics: string;
  createdAt: number;
}

interface ArchiveEntry {
  source: AgentArchiveChunkSource;
  /** null = 元数据缺失或格式不合法，探测时直接判 unavailable。 */
  stored: StoredChunk | null;
}

/** 内部信号：把不可用原因沿调用栈带到 `availability: "unavailable"` 分支。 */
class ArchiveUnavailableError extends Error {
  constructor(readonly reason: AgentArchiveUnavailableReason) {
    super(reason);
  }
}

/** projectId 与 sessionId 都来自 URL，只接受单个路径段，避免 `..`、斜杠把路径引出 chunk 目录。 */
function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

/** candidate 是否在 root 之内（含 root 本身）。win32 分支兼顾在 POSIX 上判断 Windows 绝对路径。 */
function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !win32.isAbsolute(rel))
  );
}

/** 把正文里的宿主路径替换成 `[local-path-redacted]`：data root、file URL、盘符路径、UNC、常见系统目录。 */
function redactLocalPaths(value: string): string {
  const root = dataRoot();
  const normalizedRoot = root.replace(/\\/g, "/");
  return value
    .replaceAll(root, LOCAL_PATH_REDACTION)
    .replaceAll(normalizedRoot, LOCAL_PATH_REDACTION)
    .replace(/file:\/\/[^\s"'<>`]+/gi, LOCAL_PATH_REDACTION)
    .replace(/[A-Za-z]:[\\/][^\s"'<>`]+/g, LOCAL_PATH_REDACTION)
    .replace(/\\\\[^\s"'<>`]+/g, LOCAL_PATH_REDACTION)
    .replace(
      /\/(?:Users|home|Volumes|private|tmp|var|opt|etc)\/[^\s"'<>`]+/g,
      LOCAL_PATH_REDACTION,
    );
}

/** 会话 `chunks` 列是老数据，形状不保证；解析失败返回 null，由调用方按 `metadata_missing` 处理。 */
function normalizeStoredChunk(value: unknown): StoredChunk | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { path?: unknown; topics?: unknown; createdAt?: unknown };
  if (
    typeof candidate.path !== "string" ||
    !candidate.path.trim() ||
    typeof candidate.topics !== "string" ||
    typeof candidate.createdAt !== "number" ||
    !Number.isFinite(candidate.createdAt)
  ) {
    return null;
  }
  return {
    path: candidate.path,
    topics: candidate.topics,
    createdAt: candidate.createdAt,
  };
}

/** 去重键：规范化后的数据根相对路径；元数据缺失或引用非法的条目不参与去重。 */
function canonicalChunkKey(stored: StoredChunk | null): string | null {
  if (!stored) return null;
  try {
    return normalizeStoredRef(stored.path) ?? null;
  } catch {
    return null;
  }
}

/**
 * 展开某项目下全部会话的 chunk 元数据，按 `createdAt` 降序排好。
 *
 * projectId 不是单路径段时直接返回空列表（元数据在库里也不允许出现这种 id）。
 * 没有 chunk 元数据的会话仍生成一项（`stored: null`），这样列表能显示会话标题而不是整条消失。
 */
function archiveEntries(db: MuvkaDb, projectId: string): ArchiveEntry[] {
  if (!isSinglePathSegment(projectId)) return [];
  const sessions = db
    .select({
      id: agentSessions.id,
      title: agentSessions.title,
      chunks: agentSessions.chunks,
      createdAt: agentSessions.createdAt,
      updatedAt: agentSessions.updatedAt,
    })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.updatedAt), desc(agentSessions.id))
    .all();

  // 同项目分支会让多个会话共享同一个归档文件：同一文件只列一次，归属最早创建的会话，
  // 否则检索与召回会重复命中（D-1009）。
  const owners = new Map<string, { createdAt: number; id: string }>();
  for (const session of sessions) {
    if (!Array.isArray(session.chunks)) continue;
    for (const raw of session.chunks) {
      const key = canonicalChunkKey(normalizeStoredChunk(raw));
      if (!key) continue;
      const owner = owners.get(key);
      if (
        !owner ||
        session.createdAt < owner.createdAt ||
        (session.createdAt === owner.createdAt && session.id < owner.id)
      ) {
        owners.set(key, { createdAt: session.createdAt, id: session.id });
      }
    }
  }

  return sessions
    .filter((session) => isSinglePathSegment(session.id))
    .flatMap((session) => {
      const chunks = Array.isArray(session.chunks) ? session.chunks : [null];
      return chunks.flatMap((raw, chunkIndex): ArchiveEntry[] => {
        const stored = normalizeStoredChunk(raw);
        const key = canonicalChunkKey(stored);
        if (key && owners.get(key)?.id !== session.id) return [];
        return [
          {
            source: {
              chunkId: `${session.id}:${chunkIndex}`,
              chunkIndex,
              sessionId: session.id,
              sessionTitle: redactLocalPaths(session.title),
              topics: redactLocalPaths(stored?.topics ?? ""),
              createdAt: stored?.createdAt ?? session.updatedAt,
            },
            stored,
          },
        ];
      });
    })
    .sort(
      (left, right) =>
        right.source.createdAt - left.source.createdAt ||
        left.source.sessionId.localeCompare(right.source.sessionId) ||
        left.source.chunkIndex - right.source.chunkIndex,
    );
}

/**
 * 把元数据里的相对引用解析成真实可读文件，任何一步不合法都抛 {@link ArchiveUnavailableError}。
 *
 * 顺序不能改：先查引用前缀是否属于本项目，再 realpath 复核文件确实在 chunk 目录内，
 * 最后才看类型与大小——软链接指到项目外时在第二步就被挡下。
 */
function resolveArchiveFile(projectId: string, stored: StoredChunk): string {
  let normalized: string | null;
  try {
    normalized = normalizeStoredRef(stored.path);
  } catch {
    throw new ArchiveUnavailableError("invalid_reference");
  }
  if (!normalized || !isSinglePathSegment(projectId)) {
    throw new ArchiveUnavailableError("invalid_reference");
  }

  const projectPrefix = `projects/${projectId}/chunks/`;
  if (!normalized.startsWith(projectPrefix)) {
    throw new ArchiveUnavailableError("project_mismatch");
  }

  let candidate: string;
  try {
    candidate = resolveDataPath(normalized);
  } catch {
    throw new ArchiveUnavailableError("invalid_reference");
  }
  if (!existsSync(candidate)) throw new ArchiveUnavailableError("file_missing");

  let root: string;
  let full: string;
  try {
    root = realpathSync(dataPath("projects", projectId, "chunks"));
    full = realpathSync(candidate);
  } catch {
    throw new ArchiveUnavailableError("file_missing");
  }
  if (!isInside(realpathSync(dataRoot()), root) || !isInside(root, full)) {
    throw new ArchiveUnavailableError("project_mismatch");
  }

  const stat = statSync(full);
  if (!stat.isFile()) throw new ArchiveUnavailableError("not_a_file");
  return full;
}

/**
 * 读取并脱敏归档正文；没有 `### user|assistant|tool` 分段的文件视为旧格式，抛 `legacy_format`。
 * 这个格式检查也是「文件是归档而不是随便一个文本文件」的最低校验。
 */
function* archiveSegments(full: string): Generator<string> {
  const fd = openSync(full, "r");
  const buffer = Buffer.alloc(ARCHIVE_READ_BUFFER_BYTES);
  const decoder = new StringDecoder("utf8");
  let token = "";
  let discardPath = false;
  const roots = [...new Set([dataRoot(), dataRoot().replace(/\\/g, "/")])];
  const hold = Math.max(512, ...roots.map((root) => root.length + 16));
  let rawCarry = "";
  function* consume(text: string): Generator<string> {
    for (const part of text.split(/([\s"'<>`]+)/)) {
      if (!part) continue;
      if (/^[\s"'<>`]+$/.test(part)) {
        if (token) yield redactLocalPaths(token);
        token = "";
        discardPath = false;
        yield part;
      } else if (!discardPath) {
        token += part;
        if (token.length > hold) {
          const redacted = redactLocalPaths(token);
          if (redacted !== token) {
            yield redacted;
            token = "";
            discardPath = true;
          } else {
            yield token.slice(0, -hold);
            token = token.slice(-hold);
          }
        }
      }
    }
  }
  function* consumeRaw(text: string, final = false): Generator<string> {
    rawCarry += text;
    let cut = final ? rawCarry.length : Math.max(0, rawCarry.length - hold);
    // root 中可以有空格；先跨读盘片段做字面脱敏，再按分隔符处理其他路径。
    for (const root of roots) {
      const at = rawCarry.lastIndexOf(root, cut);
      if (at >= 0 && at < cut && at + root.length > cut) cut = at;
    }
    let emitted = rawCarry.slice(0, cut);
    rawCarry = rawCarry.slice(cut);
    for (const root of roots) emitted = emitted.replaceAll(root, LOCAL_PATH_REDACTION);
    yield* consume(emitted);
  }
  try {
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      yield* consumeRaw(decoder.write(buffer.subarray(0, bytes)));
    }
    yield* consumeRaw(decoder.end(), true);
    if (token) yield redactLocalPaths(token);
  } finally {
    closeSync(fd);
  }
}

/** 遍历有界正文片段；找到归档格式后即可按调用方窗口停止，不分配整文件字符串。 */
function scanArchive(
  projectId: string,
  stored: StoredChunk,
  visit: (part: string) => boolean,
): void {
  let hasFormat = false;
  let tail = "";
  let first = true;
  let complete = false;
  for (const part of archiveSegments(resolveArchiveFile(projectId, stored))) {
    const probe = (first ? "" : "x") + tail + part;
    if (/^### (?:user|assistant|tool)\s*$/m.test(probe)) hasFormat = true;
    tail = probe.slice(-64);
    first = false;
    if (!complete) complete = !visit(part);
    if (hasFormat && complete) return;
  }
  if (!hasFormat) throw new ArchiveUnavailableError("legacy_format");
}

/** 原子写临时文件，验证可读后重命名并返回引用；调用方随后才能移除活动历史。 */
export function writeAgentArchiveChunk(projectId: string, markdown: string): string {
  return writeArchiveBytes(projectId, Buffer.from(markdown, "utf8"));
}

/** 归档写入落地：临时文件 `wx` 写入 → 大小与格式校验 → rename；任何一步失败都不留临时文件。 */
function writeArchiveBytes(projectId: string, content: Buffer): string {
  if (!isSinglePathSegment(projectId)) throw new ArchiveUnavailableError("invalid_reference");
  const dir = dataPath("projects", projectId, "chunks");
  mkdirSync(dir, { recursive: true });
  if (!isInside(realpathSync(dataRoot()), realpathSync(dir)))
    throw new ArchiveUnavailableError("project_mismatch");
  const name = `chunk-${randomUUID()}.md`;
  const full = join(dir, name);
  const temporary = `${full}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    const stored = { path: toDataRef(temporary), topics: "", createdAt: Date.now() };
    if (statSync(temporary).size !== content.byteLength)
      throw new Error("archive_write_incomplete");
    scanArchive(projectId, stored, () => false);
    renameSync(temporary, full);
    return toDataRef(full);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * 读出某项目一个归档块的原始字节，供会话复制搬到别的项目（D-1009）。
 *
 * 引用必须落在 `projects/<projectId>/chunks/` 内并通过 realpath 复核，与读取路径同一套校验；
 * 任何不可用（缺失、越界、不是文件）一律返回 null，不抛错。
 */
export async function readAgentArchiveChunkForCopy(
  projectId: string,
  ref: string,
): Promise<Buffer | null> {
  try {
    const full = resolveArchiveFile(projectId, { path: ref, topics: "", createdAt: 0 });
    return readFileSync(full);
  } catch {
    return null;
  }
}

/** 复制块写入失败：`invalid_format` 是内容不是归档格式（该块丢弃），`write_failed` 是磁盘 / 路径问题。 */
export class AgentArchiveCopyError extends Error {
  constructor(readonly kind: "invalid_format" | "write_failed") {
    super(kind);
  }
}

/**
 * 把一个归档块的字节写进目标项目的 chunks 目录并返回新引用。
 * 复用 {@link writeAgentArchiveChunk} 的落地方式：目标目录 realpath 必须在 Data Root 内，
 * 临时文件校验归档格式后才 rename。格式不合规抛 `invalid_format`，其余失败抛 `write_failed`。
 */
export function copyAgentArchiveChunk(targetProjectId: string, content: Buffer): string {
  try {
    return writeArchiveBytes(targetProjectId, content);
  } catch (error) {
    if (error instanceof ArchiveUnavailableError && error.reason === "legacy_format") {
      throw new AgentArchiveCopyError("invalid_format");
    }
    throw new AgentArchiveCopyError("write_failed");
  }
}

/**
 * 删除 {@link copyAgentArchiveChunk} 写出的块文件，用于复制准备阶段失败或事务回滚后的清理。
 * 引用必须在 `projects/<projectId>/chunks/` 内；文件不存在或引用非法时静默忽略。
 */
export function removeCopiedAgentArchiveChunk(projectId: string, ref: string): void {
  try {
    const normalized = normalizeStoredRef(ref);
    if (!normalized || !isSinglePathSegment(projectId)) return;
    if (!normalized.startsWith(`projects/${projectId}/chunks/`)) return;
    rmSync(resolveDataPath(normalized), { force: true });
  } catch {
    // 清理是尽力而为：残留文件只是孤儿，由项目 purge 整体回收。
  }
}

/**
 * 列表探测：完整读一遍文件，确认可用。读整个文件而不是只 stat，是因为旧格式文件只有读到内容才能判定。
 * 非 {@link ArchiveUnavailableError} 的意外错误（如权限被拒）一律按 `file_missing` 报，不把原始异常文本透出去。
 */
function inspectEntry(projectId: string, entry: ArchiveEntry): AgentArchiveChunkMetadata {
  if (!entry.stored) {
    return { ...entry.source, availability: "unavailable", unavailableReason: "metadata_missing" };
  }
  try {
    scanArchive(projectId, entry.stored, () => false);
    return { ...entry.source, availability: "available" };
  } catch (error) {
    return {
      ...entry.source,
      availability: "unavailable",
      unavailableReason: error instanceof ArchiveUnavailableError ? error.reason : "file_missing",
    };
  }
}

/** 归一化分页参数：非法值退回默认值，limit 再夹到 `MAX_PAGE_SIZE`。 */
function pagination(offsetInput?: number, limitInput?: number): { offset: number; limit: number } {
  const offset =
    typeof offsetInput === "number" && Number.isInteger(offsetInput) && offsetInput > 0
      ? offsetInput
      : 0;
  const requested =
    typeof limitInput === "number" && Number.isInteger(limitInput) && limitInput > 0
      ? limitInput
      : DEFAULT_PAGE_SIZE;
  return { offset, limit: Math.min(requested, MAX_PAGE_SIZE) };
}

/** 内存切片分页；`total` 用切片前的条数，`nextOffset` 到末页为 null。 */
function page<T>(items: T[], offset: number, limit: number): AgentArchivePage<T> {
  const selected = items.slice(offset, offset + limit);
  const nextOffset = offset + selected.length;
  return {
    items: selected,
    offset,
    limit,
    total: items.length,
    hasMore: nextOffset < items.length,
    nextOffset: nextOffset < items.length ? nextOffset : null,
  };
}

/**
 * 列出项目归档 chunk（分页）。先对全量条目做可用性探测再切片，所以单页耗时与项目归档总量相关；
 * 这是为了让 `total` 与每项的 `availability` 在同一时刻一致，牺牲的是延迟。
 */
export function listAgentArchiveChunks(
  db: MuvkaDb,
  input: { projectId: string; offset?: number; limit?: number },
): AgentArchivePage<AgentArchiveChunkMetadata> {
  const { offset, limit } = pagination(input.offset, input.limit);
  const selected = page(archiveEntries(db, input.projectId), offset, limit);
  return {
    ...selected,
    items: selected.items.map((entry) => inspectEntry(input.projectId, entry)),
  };
}

/** 摘要窗口：命中处往前留三分之一，让上下文可见；未命中就从文首截。 */
function excerpt(content: string, query: string): string {
  const matchAt = content.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, matchAt === -1 ? 0 : matchAt - Math.floor(MAX_SNIPPET_CHARS / 3));
  return content.slice(start, start + MAX_SNIPPET_CHARS).trim();
}

/**
 * 在项目归档中按大小写不敏感的子串搜索，元数据（会话 id、标题、主题）与正文都算命中。
 * query 先 trim 并截到 256 字符；空 query 直接返回空页，不扫文件。
 * 正文读不出来的条目只在其元数据命中时作为 unavailable 返回，避免噪声占满结果页。
 */
export function searchAgentArchive(
  db: MuvkaDb,
  input: { projectId: string; query: string; offset?: number; limit?: number },
): AgentArchivePage<AgentArchiveSearchMatch> {
  const { offset, limit } = pagination(input.offset, input.limit);
  const query = input.query.trim().slice(0, 256);
  if (!query) return page([], offset, limit);

  const allEntries = archiveEntries(db, input.projectId);
  const matches: AgentArchiveSearchMatch[] = [];
  const queryLower = query.toLowerCase();
  for (const entry of allEntries) {
    const metadataMatch = [
      entry.source.sessionId,
      entry.source.sessionTitle,
      entry.source.topics,
    ].some((value) => value.toLowerCase().includes(queryLower));
    if (!entry.stored) {
      if (metadataMatch) {
        matches.push({
          ...entry.source,
          availability: "unavailable",
          unavailableReason: "metadata_missing",
          snippet: "",
        });
      }
      continue;
    }
    try {
      let content = "";
      let snippet = "";
      let matched = false;
      scanArchive(input.projectId, entry.stored, (part) => {
        content += part;
        if (content.toLowerCase().includes(queryLower)) {
          matched = true;
          snippet = excerpt(content, query);
          return false;
        }
        content = content.slice(-(MAX_SNIPPET_CHARS + query.length));
        return true;
      });
      if (!metadataMatch && !matched) continue;
      matches.push({
        ...entry.source,
        availability: "available",
        snippet: snippet || excerpt(content, query),
      });
    } catch (error) {
      if (!metadataMatch) continue;
      matches.push({
        ...entry.source,
        availability: "unavailable",
        unavailableReason: error instanceof ArchiveUnavailableError ? error.reason : "file_missing",
        snippet: "",
      });
    }
  }
  return page(matches, offset, limit);
}

/**
 * 读取单个 chunk 正文。会话按「同项目 + 未删除」定位；越权或已删会话返回 `session_unavailable`。
 * `maxChars` 非法时用 `DEFAULT_READ_CHARS`，再夹到 `MAX_READ_CHARS`；`truncated` 标记是否被截。
 */
export function readAgentArchiveChunk(
  db: MuvkaDb,
  input: {
    projectId: string;
    sessionId: string;
    chunkIndex: number;
    maxChars?: number;
    offsetChars?: number;
  },
): AgentArchiveReadResult {
  const unavailable = (reason: AgentArchiveUnavailableReason): AgentArchiveReadResult => ({
    availability: "unavailable",
    sessionId: input.sessionId,
    chunkIndex: input.chunkIndex,
    unavailableReason: reason,
  });
  if (
    !isSinglePathSegment(input.projectId) ||
    !isSinglePathSegment(input.sessionId) ||
    !Number.isInteger(input.chunkIndex) ||
    input.chunkIndex < 0
  ) {
    return unavailable("session_unavailable");
  }

  const session = db
    .select({ title: agentSessions.title, chunks: agentSessions.chunks })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, input.projectId),
        eq(agentSessions.id, input.sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!session || !Array.isArray(session.chunks) || input.chunkIndex >= session.chunks.length) {
    return unavailable("session_unavailable");
  }

  const stored = normalizeStoredChunk(session.chunks[input.chunkIndex]);
  if (!stored) return unavailable("metadata_missing");
  try {
    const requested =
      typeof input.maxChars === "number" && Number.isInteger(input.maxChars) && input.maxChars > 0
        ? input.maxChars
        : DEFAULT_READ_CHARS;
    const maxChars = Math.min(requested, MAX_READ_CHARS);
    let offsetChars =
      typeof input.offsetChars === "number" &&
      Number.isSafeInteger(input.offsetChars) &&
      input.offsetChars >= 0
        ? input.offsetChars
        : 0;
    let position = 0;
    let window = "";
    scanArchive(input.projectId, stored, (part) => {
      const end = position + part.length;
      if (end > offsetChars && window.length <= maxChars) {
        window += part.slice(
          Math.max(0, offsetChars - position),
          Math.max(0, offsetChars + maxChars + 2 - position),
        );
      }
      position = end;
      return position <= offsetChars + maxChars;
    });
    let content = window.slice(0, maxChars);
    // 页末不能切断 emoji 的 UTF-16 surrogate pair；下一页从同一完整字符继续。
    if (/^[\uDC00-\uDFFF]/.test(content)) {
      content = content.slice(1);
      offsetChars++;
    }
    if (/[\uD800-\uDBFF]$/.test(content)) content = content.slice(0, -1);
    // maxChars=1 遇到 emoji 时返回完整字符，确保分页前进而不返回孤立 surrogate。
    if (!content && /^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(window)) content = window.slice(0, 2);
    const truncated = position > offsetChars + content.length;
    return {
      chunkId: `${input.sessionId}:${input.chunkIndex}`,
      chunkIndex: input.chunkIndex,
      sessionId: input.sessionId,
      sessionTitle: redactLocalPaths(session.title),
      topics: redactLocalPaths(stored.topics),
      createdAt: stored.createdAt,
      availability: "available",
      content,
      truncated,
      offsetChars,
      nextOffsetChars: truncated ? offsetChars + content.length : null,
    };
  } catch (error) {
    return unavailable(error instanceof ArchiveUnavailableError ? error.reason : "file_missing");
  }
}
