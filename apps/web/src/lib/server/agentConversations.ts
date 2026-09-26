/**
 * Agent 会话行的生命周期：列表、创建、软删除、标题，以及「项目当前活跃会话」的指针。
 *
 * 数据通道：agent 路由写会话与 transcript → 本模块读写 `agentSessions`；活跃会话指针存在 `settings` 表。
 * 隔离：所有查询都带 `projectId` 条件（D-024）；`persistAgentSession` 发现 sessionId 属于别的项目时直接放弃写入。
 * 不变量：
 *   1. 删除是软删除——只把 `deletedAt` 置为当前毫秒时间戳，行与 transcript 保留；
 *   2. 活跃指针失效（被删或不属于本项目）时回退到最近一条会话，而不是把指针当成事实。
 */

import { agentSessions, settings } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import {
  type AgentTranscriptSnapshot,
  normalizeAgentTranscript,
  persistedAgentTranscript,
} from "./agentTranscript";
import { serverContext } from "./context";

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

/** 把项目当前会话指向 `sessionId`；写入 settings 表，按 key 覆盖。 */
export function setActiveAgentSessionId(projectId: string, sessionId: string) {
  serverContext()
    .db.insert(settings)
    .values({ key: activeKey(projectId), value: sessionId })
    .onConflictDoUpdate({ target: settings.key, set: { value: sessionId } })
    .run();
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
/**
 * 会话列表（默认 5 条，按最后消息时间倒序）。标题为空或是兜底值时用会话里的首条用户消息现算，
 * 所以老数据不需要回填标题列。
 */
export function listAgentConversations(projectId: string, offset = 0, limit = 5) {
  return serverContext()
    .db.select({
      id: agentSessions.id,
      title: agentSessions.title,
      messages: agentSessions.messages,
      createdAt: agentSessions.createdAt,
      updatedAt: agentSessions.updatedAt,
      lastMessageAt: agentSessions.lastMessageAt,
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
