import { agentSessions, settings } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import {
  type AgentTranscriptSnapshot,
  normalizeAgentTranscript,
  persistedAgentTranscript,
} from "./agentTranscript";
import { serverContext } from "./context";

const activeKey = (projectId: string) => `agent.activeSession.${projectId}`;
const DEFAULT_TITLE = "新对话";
function clean(value?: string) {
  return (value ?? "").replace(/\s+/g, " ").trim();
}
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
function stored(value?: string) {
  const valueClean = clean(value);
  return valueClean && valueClean !== DEFAULT_TITLE ? valueClean : undefined;
}

export function setActiveAgentSessionId(projectId: string, sessionId: string) {
  serverContext()
    .db.insert(settings)
    .values({ key: activeKey(projectId), value: sessionId })
    .onConflictDoUpdate({ target: settings.key, set: { value: sessionId } })
    .run();
}
export function clearActiveAgentSessionId(projectId: string) {
  serverContext()
    .db.delete(settings)
    .where(eq(settings.key, activeKey(projectId)))
    .run();
}
export function latestAgentSession(projectId: string) {
  return serverContext()
    .db.select()
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.lastMessageAt), desc(agentSessions.updatedAt))
    .get();
}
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
