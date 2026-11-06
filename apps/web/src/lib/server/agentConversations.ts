/**
 * Agent 会话行的生命周期：列表、创建、软删除、标题，以及「项目当前活跃会话」的指针。
 *
 * 数据通道：agent 路由写会话与 transcript → 本模块读写 `agentSessions`；活跃会话指针存在 `settings` 表。
 * 隔离：所有查询都带 `projectId` 条件（D-024）；`persistAgentSession` 发现 sessionId 属于别的项目时直接放弃写入。
 * 不变量：
 *   1. 删除是软删除——只把 `deletedAt` 置为当前毫秒时间戳，行与 transcript 保留；
 *   2. 活跃指针失效（被删或不属于本项目）时回退到最近一条会话，而不是把指针当成事实。
 */

import { createHash } from "node:crypto";
import type { AgentMessage } from "@muvka/agent";
import {
  type DbTransaction,
  type MuvkaDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  settings,
} from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  AgentArchiveCopyError,
  copyAgentArchiveChunk,
  readAgentArchiveChunkForCopy,
  removeCopiedAgentArchiveChunk,
} from "./agentArchive";
import { agentTurnRegistry } from "./agentConversationRuntime";
import { type AnchorUnavailableReason, resolveBranchAnchor } from "./agentHistoryAnchors";
import {
  type AgentTranscriptMessage,
  type AgentTranscriptSnapshot,
  type AgentTranscriptTurnState,
  normalizeAgentTranscript,
  persistedAgentTranscript,
  transcriptMessageTurnId,
  truncateAgentTranscriptAt,
} from "./agentTranscript";
import { serverContext } from "./context";
import { copyContextPins, deleteContextPinsForMessages } from "./dataObjects/contextPinCommands";
import {
  copyDecisionCandidates,
  deleteProvisionalDecisionCandidatesForTurns,
} from "./dataObjects/decisionCommands";

/** 活跃会话指针的 settings key；按项目分开，切项目不会串会话。 */
const activeKey = (projectId: string) => `agent.activeSession.${projectId}`;
/** 会话标题的兜底值：没有摘要也没有用户消息时用它，且不作为「已有标题」被复用到新会话。 */
const DEFAULT_TITLE = "新对话";
/** 折叠空白，让标题与判空不受换行影响。 */
function clean(value?: string) {
  return (value ?? "").replace(/\s+/g, " ").trim();
}
/** 标题优先级：摘要 → 首条用户文本 → 会话首条 user 消息；都为空用兜底标题，超过 28 字符截断加省略号。 */
function title(input: { summary?: string; firstUserText?: string; messages?: unknown[] }) {
  const source =
    clean(input.summary) ||
    clean(input.firstUserText) ||
    clean(
      (
        (input.messages ?? []).find(
          (message) =>
            message &&
            typeof message === "object" &&
            (message as { role?: unknown }).role === "user" &&
            typeof (message as { content?: unknown }).content === "string",
        ) as { content?: string } | undefined
      )?.content,
    );
  return !source ? DEFAULT_TITLE : source.length > 28 ? `${source.slice(0, 28)}...` : source;
}
/** 读回已有标题：把兜底标题当成「还没起过名」，这样带摘要的后续轮次能补上真正的标题。 */
function stored(value?: string) {
  const valueClean = clean(value);
  return valueClean && valueClean !== DEFAULT_TITLE ? valueClean : undefined;
}

/** 写活跃会话指针；接受事务句柄，会话复制要在同一事务里设置它。 */
function writeActiveAgentSessionId(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  sessionId: string,
) {
  db.insert(settings)
    .values({ key: activeKey(projectId), value: sessionId })
    .onConflictDoUpdate({ target: settings.key, set: { value: sessionId } })
    .run();
}
/** 把项目当前会话指向 `sessionId`；写入 settings 表，按 key 覆盖。 */
export function setActiveAgentSessionId(projectId: string, sessionId: string) {
  writeActiveAgentSessionId(serverContext().db, projectId, sessionId);
}
/** 清掉该项目的活跃会话指针；下次读取时回退到最近一条会话。 */
export function clearActiveAgentSessionId(projectId: string) {
  serverContext()
    .db.delete(settings)
    .where(eq(settings.key, activeKey(projectId)))
    .run();
}
/** 项目里最近有消息的一条未删会话；没有则 undefined。 */
export function latestAgentSession(projectId: string) {
  return serverContext()
    .db.select()
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.lastMessageAt), desc(agentSessions.updatedAt))
    .get();
}
/**
 * 解析项目当前活跃会话 id。
 *
 * 指针指向的会话已删除或不属于本项目时，退回最近一条会话（仍无则 null）——指针只是缓存，
 * 会话行才是事实。调用方拿到 null 表示该项目还没有会话，需要新建。
 */
export function getActiveAgentSessionId(projectId: string): string | null {
  const db = serverContext().db;
  const value = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, activeKey(projectId)))
    .get()?.value;
  if (!value) return latestAgentSession(projectId)?.id ?? null;
  const row = db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, value),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  return row?.id ?? latestAgentSession(projectId)?.id ?? null;
}

/**
 * 写入或更新一条会话行（transcript 走 {@link saveAgentTranscriptRow}），并按需把它设为活跃会话。
 *
 * 隔离守卫：sessionId 已存在但属于别的项目时直接返回，不写任何东西——会话 id 来自客户端请求，
 * 不能被用来覆盖他人项目的会话。已有标题优先保留，只在标题还是兜底值时才用新摘要重算。
 */
export function persistAgentSession(
  projectId: string,
  serialized: Pick<typeof agentSessions.$inferInsert, "systemPrompt" | "messages" | "chunks"> & {
    sessionId: string;
  },
  options: { makeActive?: boolean; firstUserText?: string; conversationSummary?: string } = {},
) {
  const db = serverContext().db;
  const timestamp = now();
  const existingById = db
    .select()
    .from(agentSessions)
    .where(eq(agentSessions.id, serialized.sessionId))
    .get();
  if (existingById && existingById.projectId !== projectId) return;
  const existing = existingById;
  const sessionTitle =
    stored(existing?.title) ||
    title({
      summary: options.conversationSummary,
      firstUserText: options.firstUserText,
      messages: serialized.messages,
    });
  if (existing)
    db.update(agentSessions)
      .set({
        systemPrompt: serialized.systemPrompt,
        messages: serialized.messages,
        chunks: serialized.chunks,
        title: sessionTitle,
        lastMessageAt: timestamp,
        updatedAt: timestamp,
      })
      .where(
        and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, serialized.sessionId)),
      )
      .run();
  else
    db.insert(agentSessions)
      .values({
        id: serialized.sessionId,
        projectId,
        systemPrompt: serialized.systemPrompt,
        messages: serialized.messages,
        chunks: serialized.chunks,
        model: "",
        title: sessionTitle,
        deletedAt: 0,
        lastMessageAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  if (options.makeActive) setActiveAgentSessionId(projectId, serialized.sessionId);
}
/** 单独更新会话的 transcript 列；按 `projectId` + `sessionId` 定位，项目不匹配时更新 0 行。 */
export function saveAgentTranscriptRow(
  projectId: string,
  sessionId: string,
  snapshot: AgentTranscriptSnapshot | ReturnType<typeof persistedAgentTranscript>,
) {
  serverContext()
    .db.update(agentSessions)
    .set({ transcript: persistedAgentTranscript(normalizeAgentTranscript(snapshot)) })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
}
/** 会话列表项里的最近一轮摘要；供通知（D-1012）判断「刚完成 / 待审批 / 待回答 / 失败」。 */
export interface AgentConversationTurnSummary {
  id: string;
  state: AgentTranscriptTurnState;
  /** 终态写入时间，epoch 毫秒；未终结为 null。 */
  finishedAt: number | null;
  /** 仅 `waiting_input`：有待答问题为 `question`，否则是待审批 `approval`。 */
  pending: "approval" | "question" | null;
}

/** 会话列表项。`turn` 为 null 表示会话还没有任何轮次记录。 */
export interface AgentConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
  turn: AgentConversationTurnSummary | null;
}

/**
 * 会话列表（默认 5 条，按最后消息时间倒序）。标题为空或是兜底值时用会话里的首条用户消息现算，
 * 所以老数据不需要回填标题列。
 *
 * turn 摘要用库内 JSON 提取函数直接取 transcript 的 `$.turn` 与 `$.pendingUserQuestion`，
 * 不在应用层解析整列 transcript（列表一次最多 100 条，transcript 可达数 MB）。
 */
export function listAgentConversations(
  projectId: string,
  offset = 0,
  limit = 5,
): AgentConversationSummary[] {
  return serverContext()
    .db.select({
      id: agentSessions.id,
      title: agentSessions.title,
      messages: agentSessions.messages,
      createdAt: agentSessions.createdAt,
      updatedAt: agentSessions.updatedAt,
      lastMessageAt: agentSessions.lastMessageAt,
      turnId: sql<string | null>`json_extract(${agentSessions.transcript}, '$.turn.id')`,
      turnState: sql<AgentTranscriptTurnState | null>`json_extract(${agentSessions.transcript}, '$.turn.state')`,
      turnFinishedAt: sql<
        number | null
      >`json_extract(${agentSessions.transcript}, '$.turn.finishedAt')`,
      hasQuestion: sql<number>`json_extract(${agentSessions.transcript}, '$.pendingUserQuestion') IS NOT NULL`,
    })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.lastMessageAt), desc(agentSessions.updatedAt))
    .limit(limit)
    .offset(offset)
    .all()
    .map((row) => ({
      id: row.id,
      title: stored(row.title) || title({ messages: row.messages as unknown[] }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessageAt: row.lastMessageAt,
      turn:
        row.turnId && row.turnState
          ? {
              id: row.turnId,
              state: row.turnState,
              finishedAt: row.turnFinishedAt ?? null,
              pending:
                row.turnState === "waiting_input"
                  ? row.hasQuestion
                    ? ("question" as const)
                    : ("approval" as const)
                  : null,
            }
          : null,
    }));
}
/** 新建空会话并立即设为活跃：标题留空，等第一轮结束后由摘要补上。返回新会话 id。 */
export function createAgentConversation(projectId: string) {
  const id = newId("ses");
  const timestamp = now();
  serverContext()
    .db.insert(agentSessions)
    .values({
      id,
      projectId,
      systemPrompt: "",
      messages: [],
      chunks: [],
      model: "",
      title: "",
      deletedAt: 0,
      lastMessageAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  setActiveAgentSessionId(projectId, id);
  return id;
}
/**
 * 软删除一条会话：置 `deletedAt` 为当前毫秒时间戳。删的是活跃会话时，把活跃指针改指最近一条剩余会话，
 * 没有剩余就清掉指针。会话不存在或不属于本项目时返回 false，不做写入。
 */
export function deleteAgentConversation(projectId: string, sessionId: string) {
  const db = serverContext().db;
  const existing = db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!existing) return false;
  const timestamp = now();
  db.update(agentSessions)
    .set({ deletedAt: timestamp, updatedAt: timestamp })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
  if (getActiveAgentSessionId(projectId) === sessionId) {
    const next = latestAgentSession(projectId)?.id;
    if (next) setActiveAgentSessionId(projectId, next);
    else clearActiveAgentSessionId(projectId);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// 会话复制（D-1009）与编辑截断（D-1008 库部分）
// ---------------------------------------------------------------------------------------------

/** 归档块在复制后不可用时，正文里旧引用的替换文本。 */
const ARCHIVE_UNAVAILABLE_TEXT = "[archived chunk unavailable]";
/** 内容重写时不能动的取值：媒体类型这类协议字段不是用户内容。 */
const STRUCTURAL_KEYS = new Set(["type", "mediaType", "mimeType", "contentType"]);

export interface AgentSessionCopySource {
  /** 源库句柄：主库，或包导入 / 克隆升级后的项目切片库。 */
  db: MuvkaDb;
  /** 源库中的项目 id。 */
  projectId: string;
  sessionId: string;
  /**
   * 归档块读取器：传入源 chunks 引用，返回正文字节；null 表示不可用（不复制，`chunkRefMap` 记 null）。
   * 缺省读源项目 chunks 目录（前缀 + realpath 校验）；包导入时由调用方传「读包内条目」的实现。
   */
  readChunk?: (ref: string) => Promise<Buffer | null>;
}

export interface AgentSessionCopyTarget {
  projectId: string;
  /** 缺省生成新 id；克隆可传自己 id 映射表里的新 id。 */
  sessionId?: string;
  /** 缺省沿用源标题。 */
  title?: string;
  makeActive?: boolean;
}

export interface AgentSessionCopyRewrite {
  /**
   * 内容重写钩子：对所有「内容」字符串叶子与 JSON 对象键调用（provider 消息正文 / 文本块 / 工具参数与结果、
   * transcript 正文 / parts / 工具参数与结果 / 附件 url、钉快照、候选标题与正文）。
   * 结构 id（会话、轮次、消息、钉、候选主键）不经此钩子，由复制契约自己重映射。缺省恒等。
   */
  text?: (value: string) => string;
  /** 钉的剧集作用域；返回 null 丢弃该钉。缺省恒等。 */
  episodeId?: (episodeId: string) => string | null;
  /**
   * 已确认候选指向的记忆行；返回 null 不复制该候选。同项目同库时缺省恒等；
   * 跨项目或跨库未提供即 `rewrite_required`。
   */
  confirmedMemoryId?: (memoryId: string) => string | null;
}

export interface AgentSessionCopyRequest {
  source: AgentSessionCopySource;
  target: AgentSessionCopyTarget;
  /** null 表示整个会话；否则复制到该轮结束（含）。 */
  throughTurnId: string | null;
  rewrite?: AgentSessionCopyRewrite;
}

export interface AgentSessionCopyResult {
  sessionId: string;
  turnIdMap: ReadonlyMap<string, string>;
  messageIdMap: ReadonlyMap<string, string>;
  /** null 表示源归档不可用，未复制。 */
  chunkRefMap: ReadonlyMap<string, string | null>;
  /** 源中未结束的轮次在副本里被标为中断时给出新轮次 id。 */
  interruptedTurnId: string | null;
  copied: {
    providerMessages: number;
    transcriptMessages: number;
    chunks: number;
    pins: number;
    decisionCandidates: number;
  };
}

export interface PreparedAgentSessionCopy {
  readonly sessionId: string;
  /** 同步：在调用方事务内写入会话行、钉与决策候选；不自开事务、不做 I/O、不读源库。只能调用一次。 */
  commit(tx: DbTransaction): AgentSessionCopyResult;
  /**
   * 删除准备阶段写入目标 chunks 目录的文件。调用方事务回滚或放弃时必须调用；
   * commit 所在事务已提交时是空操作（靠查会话行判断，不靠调用顺序）。
   */
  discard(): void;
}

export type AgentSessionCopyErrorCode =
  | "source_not_found"
  | "turn_not_found"
  | "branch_point_unavailable"
  | "active_turn"
  | "archive_copy_failed"
  | "rewrite_required";

export class AgentSessionCopyError extends Error {
  constructor(
    readonly code: AgentSessionCopyErrorCode,
    readonly reason?: AnchorUnavailableReason,
  ) {
    super(reason ? `${code}:${reason}` : code);
    this.name = "AgentSessionCopyError";
  }
}

/** 是不是主库：只有主库才有轮次注册表，也只有主库内才能共享归档。 */
function isServerDb(db: MuvkaDb): boolean {
  try {
    return serverContext().db === db;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 递归改写一棵 JSON 内容：字符串叶子与对象键都过 `fn`；`STRUCTURAL_KEYS` 对应的取值保持原样。
 * 用于工具参数、工具结果、多模态内容块这类「内容」子树，不用于带结构 id 的外层对象。
 */
function mapContent(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapContent(item, fn));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[fn(key)] = STRUCTURAL_KEYS.has(key) ? child : mapContent(child, fn);
    }
    return out;
  }
  return value;
}

/** 源会话 `chunks` 列里的条目；字段不合法的跳过。 */
function storedChunks(value: unknown): { path: string; topics: string; createdAt: number }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!isRecord(raw) || typeof raw.path !== "string" || !raw.path.trim()) return [];
    return [
      {
        path: raw.path,
        topics: typeof raw.topics === "string" ? raw.topics : "",
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
      },
    ];
  });
}

/**
 * 复制准备阶段（异步，事务外）：读源会话快照、算切点、重映射结构 id、改写内容、搬运归档块，
 * 返回可在调用方事务内同步提交的结果。失败时已写的归档文件先删再抛，库未动。
 *
 * 分支与项目克隆 / 包导入都只经这里复制会话，不得在别处另写。
 */
export async function prepareAgentSessionCopy(
  request: AgentSessionCopyRequest,
): Promise<PreparedAgentSessionCopy> {
  const { source, target } = request;
  const sourceRow = source.db
    .select()
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, source.projectId),
        eq(agentSessions.id, source.sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!sourceRow) throw new AgentSessionCopyError("source_not_found");
  const sourceIsServerDb = isServerDb(source.db);
  if (
    request.throughTurnId === null &&
    sourceIsServerDb &&
    agentTurnRegistry.snapshot(source.projectId, source.sessionId)
  ) {
    throw new AgentSessionCopyError("active_turn");
  }

  const sourcePins = source.db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, source.projectId),
        eq(agentContextPins.sessionId, source.sessionId),
      ),
    )
    .all();
  const sourceCandidates = source.db
    .select()
    .from(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, source.projectId),
        eq(agentDecisionCandidates.sessionId, source.sessionId),
      ),
    )
    .all();

  const provider = (Array.isArray(sourceRow.messages) ? sourceRow.messages : []).filter(
    isRecord,
  ) as unknown as AgentMessage[];
  const sourceTranscript = normalizeAgentTranscript(sourceRow.transcript);
  let providerCut = provider.length;
  let transcriptCut = sourceTranscript.messages.length;
  if (request.throughTurnId !== null) {
    const throughTurnId = request.throughTurnId;
    const last = sourceTranscript.messages.findLast(
      (message) => transcriptMessageTurnId(message) === throughTurnId,
    );
    if (!last) throw new AgentSessionCopyError("turn_not_found");
    const anchor = resolveBranchAnchor(provider, sourceTranscript, last.id);
    if (!anchor.ok) throw new AgentSessionCopyError("branch_point_unavailable", anchor.reason);
    providerCut = anchor.providerCut;
    transcriptCut = anchor.transcriptCut;
  }
  const copiedProvider = provider.slice(0, providerCut);
  const copiedTranscriptMessages = sourceTranscript.messages.slice(0, transcriptCut);
  const includesLastTurn = transcriptCut === sourceTranscript.messages.length;

  // 结构 id 重映射：轮次 id 换会话前缀，transcript 消息 id 换掉其中的轮次部分。
  const sessionId = target.sessionId ?? newId("ses");
  const sourcePrefix = `${source.sessionId}:`;
  const mapTurnId = (turnId: string) =>
    turnId.startsWith(sourcePrefix)
      ? `${sessionId}:${turnId.slice(sourcePrefix.length)}`
      : `${sessionId}:${turnId}`;
  const turnIdMap = new Map<string, string>();
  const noteTurn = (turnId: string | null | undefined) => {
    if (turnId && !turnIdMap.has(turnId)) turnIdMap.set(turnId, mapTurnId(turnId));
  };
  const messageIdMap = new Map<string, string>();
  for (const message of copiedTranscriptMessages) {
    const turnId = transcriptMessageTurnId(message);
    noteTurn(turnId);
    messageIdMap.set(
      message.id,
      turnId ? `${mapTurnId(turnId)}${message.id.slice(turnId.length)}` : message.id,
    );
  }
  for (const message of copiedProvider) noteTurn(message.turnId);
  if (includesLastTurn) noteTurn(sourceTranscript.turn?.id);

  // 候选的记忆映射先于归档块处理：rewrite_required 是纯校验，不该写完文件才发现。
  const rewrite = request.rewrite ?? {};
  const sameProjectSameDb = sourceIsServerDb && source.projectId === target.projectId;
  const pendingCandidates = sourceCandidates.filter((candidate) => turnIdMap.has(candidate.turnId));
  const mappedMemoryIds = new Map<string, string | null>();
  for (const candidate of pendingCandidates) {
    const memoryId = candidate.confirmedMemoryId;
    if (!memoryId) continue;
    if (rewrite.confirmedMemoryId) {
      mappedMemoryIds.set(memoryId, rewrite.confirmedMemoryId(memoryId));
    } else if (sameProjectSameDb) {
      mappedMemoryIds.set(memoryId, memoryId);
    } else {
      throw new AgentSessionCopyError("rewrite_required");
    }
  }

  const written: string[] = [];
  try {
    // 归档块：同项目分支共享引用，其余一律复制。
    const chunkRefMap = new Map<string, string | null>();
    const chunks: { path: string; topics: string; createdAt: number }[] = [];
    const share = sourceIsServerDb && !source.readChunk && source.projectId === target.projectId;
    const readChunk =
      source.readChunk ?? ((ref: string) => readAgentArchiveChunkForCopy(source.projectId, ref));
    for (const chunk of storedChunks(sourceRow.chunks)) {
      if (share) {
        chunkRefMap.set(chunk.path, chunk.path);
        chunks.push({ ...chunk });
        continue;
      }
      let bytes: Buffer | null = null;
      try {
        bytes = await readChunk(chunk.path);
      } catch {
        bytes = null;
      }
      if (!bytes) {
        chunkRefMap.set(chunk.path, null);
        continue;
      }
      try {
        const ref = copyAgentArchiveChunk(target.projectId, bytes);
        written.push(ref);
        chunkRefMap.set(chunk.path, ref);
        chunks.push({ path: ref, topics: chunk.topics, createdAt: chunk.createdAt });
      } catch (error) {
        if (error instanceof AgentArchiveCopyError && error.kind === "invalid_format") {
          chunkRefMap.set(chunk.path, null);
          continue;
        }
        throw new AgentSessionCopyError("archive_copy_failed");
      }
    }

    // 内容改写：先换归档引用（调用方钩子看不到旧引用），再过钩子。
    const chunkRefs = [...chunkRefMap.entries()]
      .filter(([from, to]) => from !== to)
      .sort(([left], [right]) => right.length - left.length);
    const hook = rewrite.text ?? ((value: string) => value);
    const text = (value: string) => {
      let next = value;
      for (const [from, to] of chunkRefs) {
        next = next.replaceAll(from, to ?? ARCHIVE_UNAVAILABLE_TEXT);
      }
      return hook(next);
    };

    const timestamp = now();
    const messages = copiedProvider.map((message) =>
      rewriteProviderMessage(message, { text, mapTurnId, chunkRefMap }),
    );
    const sourceTurn = includesLastTurn ? sourceTranscript.turn : null;
    const interrupted = sourceTurn?.state === "running" || sourceTurn?.state === "waiting_input";
    const transcriptMessages = copiedTranscriptMessages.map((message) =>
      rewriteTranscriptMessage(message, {
        text,
        mapTurnId,
        id: messageIdMap.get(message.id) ?? message.id,
        sessionId,
        projectId: target.projectId,
      }),
    );
    const turn = sourceTurn
      ? interrupted
        ? {
            id: mapTurnId(sourceTurn.id),
            state: "interrupted" as const,
            startedAt: sourceTurn.startedAt,
            finishedAt: timestamp,
            errorCode: "interrupted",
          }
        : { ...sourceTurn, id: mapTurnId(sourceTurn.id) }
      : null;
    const transcript = persistedAgentTranscript(
      normalizeAgentTranscript({
        version: 1,
        messages: transcriptMessages,
        pendingUserQuestion: null,
        turn,
        revision: 1,
      }),
    );

    const pinRows: (typeof agentContextPins.$inferInsert)[] = [];
    for (const pin of sourcePins) {
      const messageId = messageIdMap.get(pin.messageId);
      if (!messageId) continue;
      let episodeId = pin.episodeId;
      if (episodeId !== "" && rewrite.episodeId) {
        const mapped = rewrite.episodeId(episodeId);
        if (mapped === null) continue;
        episodeId = mapped;
      }
      const snapshot = text(pin.snapshot);
      pinRows.push({
        id: newId("pin"),
        projectId: target.projectId,
        sessionId,
        episodeId,
        messageId,
        enabled: pin.enabled,
        order: pin.order,
        snapshot,
        contentHash: createHash("sha256").update(snapshot, "utf8").digest("hex"),
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    const candidateRows: (typeof agentDecisionCandidates.$inferInsert)[] = [];
    for (const candidate of pendingCandidates) {
      let confirmedMemoryId: string | null = null;
      if (candidate.confirmedMemoryId) {
        confirmedMemoryId = mappedMemoryIds.get(candidate.confirmedMemoryId) ?? null;
        if (confirmedMemoryId === null) continue;
      }
      candidateRows.push({
        id: newId("decision_candidate"),
        projectId: target.projectId,
        sessionId,
        turnId: turnIdMap.get(candidate.turnId) ?? mapTurnId(candidate.turnId),
        fingerprint: candidate.fingerprint,
        decisionKey: candidate.decisionKey,
        title: text(candidate.title),
        content: text(candidate.content),
        status: candidate.status,
        confirmedMemoryId,
        confirmedAt: candidate.confirmedAt,
        confirmedBy: candidate.confirmedBy,
        rejectedAt: candidate.rejectedAt,
        rejectedBy: candidate.rejectedBy,
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt,
      });
    }

    return createPreparedCopy({
      result: {
        sessionId,
        turnIdMap,
        messageIdMap,
        chunkRefMap,
        interruptedTurnId: interrupted && sourceTurn ? mapTurnId(sourceTurn.id) : null,
        copied: {
          providerMessages: messages.length,
          transcriptMessages: transcriptMessages.length,
          chunks: chunks.length,
          pins: pinRows.length,
          decisionCandidates: candidateRows.length,
        },
      },
      written,
      targetProjectId: target.projectId,
      makeActive: target.makeActive === true,
      row: {
        id: sessionId,
        projectId: target.projectId,
        systemPrompt: sourceRow.systemPrompt,
        messages,
        transcript,
        chunks,
        model: sourceRow.model,
        title: target.title ?? sourceRow.title,
      },
      pinRows,
      candidateRows,
    });
  } catch (error) {
    for (const ref of written) removeCopiedAgentArchiveChunk(target.projectId, ref);
    throw error;
  }
}

/** 把准备好的行与文件清单包成两阶段句柄；commit 只用调用方事务。 */
function createPreparedCopy(input: {
  result: AgentSessionCopyResult;
  written: string[];
  targetProjectId: string;
  makeActive: boolean;
  row: Pick<
    typeof agentSessions.$inferInsert,
    "id" | "projectId" | "systemPrompt" | "messages" | "transcript" | "chunks" | "model" | "title"
  >;
  pinRows: (typeof agentContextPins.$inferInsert)[];
  candidateRows: (typeof agentDecisionCandidates.$inferInsert)[];
}): PreparedAgentSessionCopy {
  let committedTx: DbTransaction | null = null;
  let discarded = false;
  return {
    sessionId: input.result.sessionId,
    commit(tx) {
      if (committedTx || discarded) throw new Error("agent_session_copy_unavailable");
      committedTx = tx;
      const timestamp = now();
      tx.insert(agentSessions)
        .values({
          ...input.row,
          deletedAt: 0,
          lastMessageAt: timestamp,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      copyContextPins(tx, input.pinRows);
      copyDecisionCandidates(tx, input.candidateRows);
      if (input.makeActive) {
        writeActiveAgentSessionId(tx, input.targetProjectId, input.result.sessionId);
      }
      return input.result;
    },
    discard() {
      if (discarded) return;
      if (committedTx) {
        // 事务已提交（会话行在）就不能删文件；事务回滚后同一句柄查不到行，才清理。
        try {
          const row = committedTx
            .select({ id: agentSessions.id })
            .from(agentSessions)
            .where(eq(agentSessions.id, input.result.sessionId))
            .get();
          if (row) return;
        } catch {
          return;
        }
      }
      discarded = true;
      for (const ref of input.written) removeCopiedAgentArchiveChunk(input.targetProjectId, ref);
    },
  };
}

/** 改写一条 provider 消息：换轮次 id、归档路径，作废待审批结果，内容走重写钩子。 */
function rewriteProviderMessage(
  message: AgentMessage,
  ctx: {
    text: (value: string) => string;
    mapTurnId: (turnId: string) => string;
    chunkRefMap: ReadonlyMap<string, string | null>;
  },
): AgentMessage {
  const out: Record<string, unknown> = { ...message };
  if (message.turnId) out.turnId = ctx.mapTurnId(message.turnId);
  if (message.chunkPath) {
    const mapped = ctx.chunkRefMap.get(message.chunkPath);
    if (mapped) out.chunkPath = mapped;
    else out.chunkPath = undefined;
  }
  if (message.role === "tool" && typeof message.content === "string") {
    out.content = pendingApprovalResult(message.content)
      ? JSON.stringify({ status: "invalidated", reason: "approval_not_copied" })
      : ctx.text(message.content);
  } else if (typeof message.content === "string") {
    out.content = ctx.text(message.content);
  } else if (Array.isArray(message.content)) {
    out.content = mapContent(message.content, ctx.text);
  }
  if (message.reasoning) out.reasoning = ctx.text(message.reasoning);
  if (message.topics) out.topics = ctx.text(message.topics);
  if (message.files) {
    out.files = message.files.map((file) => ({
      ...file,
      ...(file.url ? { url: ctx.text(file.url) } : {}),
    }));
  }
  if (message.toolCalls) {
    out.toolCalls = message.toolCalls.map((call) => ({
      ...call,
      arguments: mapContent(call.arguments, ctx.text) as Record<string, unknown>,
    }));
  }
  return out as unknown as AgentMessage;
}

/** 待审批工具结果带 `approvalContinuation`：副本没有审批凭证，续跑元数据必须作废。 */
function pendingApprovalResult(content: string): boolean {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) && "approvalContinuation" in parsed;
  } catch {
    return false;
  }
}

/** 改写一条 transcript 消息：换 id、内容走钩子，待批审批 part 作废并指向新会话 / 轮次。 */
function rewriteTranscriptMessage(
  message: AgentTranscriptMessage,
  ctx: {
    text: (value: string) => string;
    mapTurnId: (turnId: string) => string;
    id: string;
    sessionId: string;
    projectId: string;
  },
): AgentTranscriptMessage {
  return {
    ...message,
    id: ctx.id,
    content: ctx.text(message.content),
    ...(message.parts
      ? {
          parts: message.parts.map((part) => {
            if (part.type === "text") return { ...part, text: ctx.text(part.text) };
            if (part.type === "reasoning") return { ...part, reasoning: ctx.text(part.reasoning) };
            if (part.type === "approval") {
              const approval = part.approval;
              return {
                ...part,
                approval: {
                  ...approval,
                  ...(approval.projectId ? { projectId: ctx.projectId } : {}),
                  ...(approval.sessionId ? { sessionId: ctx.sessionId } : {}),
                  ...(approval.turnId ? { turnId: ctx.mapTurnId(approval.turnId) } : {}),
                  ...(approval.status === "requested"
                    ? { status: "invalidated" as const, reason: "approval_not_copied" }
                    : {}),
                },
              };
            }
            return {
              ...part,
              toolInvocation: {
                ...part.toolInvocation,
                args: mapContent(part.toolInvocation.args, ctx.text),
                ...(part.toolInvocation.state === "result"
                  ? { result: mapContent(part.toolInvocation.result, ctx.text) }
                  : {}),
              },
            };
          }),
        }
      : {}),
    ...(message.experimental_attachments
      ? {
          experimental_attachments: message.experimental_attachments.map((attachment) => ({
            ...attachment,
            url: ctx.text(attachment.url),
          })),
        }
      : {}),
  };
}

/**
 * 分支用的便捷入口：准备 → 在主库自己的事务里提交 → 失败则 discard。
 * 项目克隆 / 包导入不用它，它们要把多个会话放进同一个事务。
 */
export async function branchAgentSession(
  db: MuvkaDb,
  request: AgentSessionCopyRequest,
): Promise<AgentSessionCopyResult> {
  const prepared = await prepareAgentSessionCopy(request);
  try {
    return db.transaction((tx) => prepared.commit(tx));
  } catch (error) {
    prepared.discard();
    throw error;
  }
}

/**
 * 编辑重发的库部分：同一事务内把会话的 provider 历史与 transcript 截到锚点之前，
 * 删被截消息上的钉与被截轮次上的暂定候选（已确认 / 已拒绝的保留）。
 *
 * 锚点下标来自 `resolveEditAnchor`。被截轮次对项目状态做过的写入不回退（INV-5）。
 */
export function truncateAgentConversation(
  db: MuvkaDb | DbTransaction,
  input: {
    projectId: string;
    sessionId: string;
    transcriptIndex: number;
    providerIndex: number;
  },
): { removedTurnIds: string[]; removedMessageIds: string[] } {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.projectId, input.projectId),
          eq(agentSessions.id, input.sessionId),
          eq(agentSessions.deletedAt, 0),
        ),
      )
      .get();
    if (!row) throw new Error("session_not_found");
    const provider = Array.isArray(row.messages) ? row.messages : [];
    const transcript = normalizeAgentTranscript(row.transcript);
    const removed = transcript.messages.slice(input.transcriptIndex);
    const removedTurnIds: string[] = [];
    const noteTurn = (turnId: string | null | undefined) => {
      if (turnId && !removedTurnIds.includes(turnId)) removedTurnIds.push(turnId);
    };
    for (const message of removed) noteTurn(transcriptMessageTurnId(message));
    for (const message of provider.slice(input.providerIndex)) {
      if (isRecord(message)) noteTurn(typeof message.turnId === "string" ? message.turnId : null);
    }
    const removedMessageIds = removed.map((message) => message.id);
    tx.update(agentSessions)
      .set({
        messages: provider.slice(0, input.providerIndex),
        transcript: persistedAgentTranscript(
          truncateAgentTranscriptAt(transcript, input.transcriptIndex),
        ),
        updatedAt: now(),
      })
      .where(
        and(eq(agentSessions.projectId, input.projectId), eq(agentSessions.id, input.sessionId)),
      )
      .run();
    deleteContextPinsForMessages(tx, {
      projectId: input.projectId,
      sessionId: input.sessionId,
      messageIds: removedMessageIds,
    });
    deleteProvisionalDecisionCandidatesForTurns(tx, {
      projectId: input.projectId,
      sessionId: input.sessionId,
      turnIds: removedTurnIds,
    });
    return { removedTurnIds, removedMessageIds };
  });
}
