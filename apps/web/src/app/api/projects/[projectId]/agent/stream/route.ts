import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentSessionNotFoundError,
  ensureEpisodeSkeleton,
  getAgentSession,
  loadAgentTranscript,
  resolveEpisodeId,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { createAgentDocStreamBridge } from "@/lib/server/agentDocStream";
import { createAgentStoryboardStreamBridge } from "@/lib/server/agentStoryboardStream";
import {
  agentUsageAnnotation,
  createAgentStreamWriterState,
  truncateAgentResult,
  writeAgentStreamEvent,
  writeAgentTurnFinish,
} from "@/lib/server/agentStreamWriter";
import { beginAgentTranscriptTurn } from "@/lib/server/agentTranscript";
import { createAgentTranscriptPersistence } from "@/lib/server/agentTranscriptStore";
import { auditOwner } from "@/lib/server/audit/auditOwner";
import { createAuditTurnListener } from "@/lib/server/audit/auditTurn";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { defaultTextModelName } from "@/lib/server/llm";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
import { listSkills } from "@/lib/server/skills";
import type { SessionEvent } from "@markartland/agent";
import {
  assets,
  chapters,
  dataPath,
  episodeProductionWorkspaces,
  scriptEpisodes,
  scriptWorkspaces,
  toDataRef,
} from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import { createDataStreamResponse } from "ai";
import { and, desc, eq, like } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

export const maxDuration = 600;

const Attachment = z.object({
  name: z.string().optional(),
  contentType: z.string().optional(),
  url: z.string(),
});

const Body = z.object({
  messages: z
    .array(
      z.object({
        role: z.string(),
        content: z.string().default(""),
        experimental_attachments: z.array(Attachment).optional(),
      }),
    )
    .min(1),
  /** per-conversation text-model override (encoded "provider::model"); when absent the single global default is used */
  model: z.string().nullable().optional(),
  sessionId: z.string().optional(),
  context: z
    .object({
      stage: z.string(),
      route: z.string().optional(),
      activeTab: z.string().optional(),
      scriptEpisodeId: z.string().optional(),
    })
    .optional(),
});

const STREAM_EVENT_ROUTE_DECISIONS: Record<
  SessionEvent["type"],
  "serialize" | "persist" | "buffer" | "ignore"
> = {
  turn_started: "persist",
  skill_started: "ignore",
  flow_guard: "persist",
  assistant_delta: "serialize",
  assistant_text: "serialize",
  reasoning_delta: "serialize",
  tool_call: "serialize",
  tool_result: "serialize",
  usage: "buffer",
  state_changed: "serialize",
  user_question: "serialize",
  compressed: "ignore",
  prewarmed: "ignore",
};

/**
 * Streaming agent turn in the AI SDK data-stream protocol: reasoning and text
 * arrive as deltas, tool rounds as tool-call/result parts, plus `sync` data
 * items so the host page refreshes structured content the agent touched.
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const last = [...parsed.data.messages].reverse().find((m) => m.role === "user");
  if (!last?.content.trim() && !last?.experimental_attachments?.length) {
    return NextResponse.json({ error: "empty_message" }, { status: 400 });
  }

  const { db } = serverContext();
  // Resolve the model for THIS turn once, at the route, so the audit trace
  // records exactly what runs: per-conversation dialog override → single global
  // default. Threaded explicitly into session.send (resolveModel inside the
  // session remains only a last-resort fallback) so audit == runtime.
  const effectiveModel = parsed.data.model ?? defaultTextModelName(db, projectId);
  // Preflight: no enabled text provider → don't open a doomed turn that just
  // errors mid-stream. Tell the user to configure/connect a model service.
  if (!effectiveModel) {
    return NextResponse.json({ error: "model_not_configured", kind: "text" }, { status: 409 });
  }
  const { text, transcriptAttachments } = buildAgentMessage(
    db,
    projectId,
    last.content,
    last.experimental_attachments ?? [],
  );
  const projectContext = buildProjectAgentTurnContext(db, projectId, parsed.data.context);

  let agentRuntime: ReturnType<typeof getAgentSession>;
  try {
    agentRuntime = getAgentSession(projectId, parsed.data.sessionId);
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }
  const { session, idle } = agentRuntime;

  return createDataStreamResponse({
    async execute(writer) {
      // A new message aborts the previous in-flight turn for this conversation.
      // Request disconnects are not cancellation: switching pages/windows
      // closes the stream, but the agent turn should still finish and persist.
      const turn = new AbortController();
      let release!: () => void;
      const settled = new Promise<void>((resolve) => {
        release = resolve;
      });
      const activeTurn = agentTurnRegistry.begin({
        projectId,
        sessionId: session.sessionId,
        controller: turn,
        settled,
      });

      // The session is shared per conversation — wait for the aborted turn's
      // rollback to finish before starting ours, or both histories corrupt.
      await activeTurn.previous?.settled.catch(() => {});
      if (turn.signal.aborted) {
        agentTurnRegistry.finish(projectId, session.sessionId, turn);
        release();
        return;
      }
      // Open the audit trace for this turn. Everything the turn does (model
      // rounds via llm.ts, state reads/writes via the audited state access, and
      // the session events below) funnels into this single traceId.
      const auditTrace = auditOwner.openTrace({
        kind: "chat_turn",
        projectId,
        sessionId: session.sessionId,
        userText: last.content,
        model: effectiveModel ?? undefined,
        skillsAvailable: safeListSkillNames(),
      });
      const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
      const unsubscribeAudit = session.subscribe(auditTurn.listener);

      const state = createAgentStreamWriterState();
      const persistTurn = () => {
        saveAgentSession(projectId, session.sessionId, {
          makeActive: true,
          firstUserText: last.content,
        });
      };
      persistTurn();
      const transcript = beginAgentTranscriptTurn(
        loadAgentTranscript(projectId, session.sessionId, session.visibleHistory()),
        {
          turnId: `${session.sessionId}:${activeTurn.startedAt}`,
          content: last.content,
          startedAt: activeTurn.startedAt,
          experimental_attachments: transcriptAttachments,
        },
      );
      const transcriptPersistence = createAgentTranscriptPersistence({
        initial: transcript,
        save: (snapshot) => {
          try {
            saveAgentTranscript(projectId, session.sessionId, snapshot);
          } catch (error) {
            console.error("agent transcript persistence failed:", error);
          }
        },
      });
      transcriptPersistence.flush();
      // Mirror in-progress tagged documents into their destination panels.
      const docBridge = createAgentDocStreamBridge({
        projectId,
        userText: last.content,
        surfaceScriptEpisodeId: parsed.data.context?.scriptEpisodeId,
        // When the bridge detects a <scriptItem> opening tag for a new episode
        // number, immediately create a skeleton DB row so the real id (not the
        // ep#N placeholder) becomes the stream key for this turn. Downstream
        // panels subscribed by real id can then display live streaming output
        // even before the authoritative capture runs at message-end.
        onEpisodeNeeded: (episode) => {
          try {
            return ensureEpisodeSkeleton(projectId, episode);
          } catch (err) {
            console.error("ensureEpisodeSkeleton failed:", err);
            return null;
          }
        },
        // For episodes that already exist in a prior turn, translate ep#N to
        // the real id without creating anything.
        onResolveEpisode: (episode) => {
          try {
            return resolveEpisodeId(projectId, episode);
          } catch (err) {
            console.error("resolveEpisodeId failed:", err);
            return null;
          }
        },
      });
      const storyboardBridge = createAgentStoryboardStreamBridge({ projectId });
      let assistantText = "";
      const handler = (event: SessionEvent) => {
        if (event.type === "skill_started") {
          docBridge.startSkill(event.skillName);
        }
        if (event.type === "assistant_delta") {
          assistantText += event.text;
          // The session emits to listeners WITHOUT isolating their errors
          // (session.ts emit()), so a throw here would abort the turn and drop
          // text. The doc-stream mirror is best-effort: never let it break a turn.
          try {
            docBridge.feed(assistantText);
          } catch (err) {
            console.error("agent doc stream bridge failed:", err);
          }
        }
        if (event.type === "tool_call") {
          docBridge.feedToolCall(event.call);
          storyboardBridge.feedToolCall(event.call);
        }
        if (event.type === "tool_result") {
          docBridge.settleToolResult(event.callId, event.result);
          storyboardBridge.settleToolResult(event.callId, event.result);
        }
        const decision = STREAM_EVENT_ROUTE_DECISIONS[event.type];
        if (event.type !== "usage") {
          transcriptPersistence.record(
            event,
            event.type === "tool_result"
              ? { displayToolResult: truncateAgentResult(event.result) }
              : {},
          );
        }
        // Record into the live buffer before writing so a re-attaching client
        // can replay every event that predated its connection.
        if (decision !== "ignore") agentTurnRegistry.record(projectId, session.sessionId, event);
        if (event.type === "turn_started") persistTurn();
        writeAgentStreamEvent(writer, event, state, { projectId, sessionId: session.sessionId });
      };
      const unsubscribe = session.subscribe(handler);
      let usagePersisted = false;
      const persistUsage = () => {
        if (usagePersisted) return;
        usagePersisted = true;
        const usage = agentUsageAnnotation(state, db, projectId, effectiveModel ?? undefined);
        transcriptPersistence.record({ type: "usage", usage: state.totals }, { usage });
      };

      try {
        await auditOwner.runInTrace(auditTrace, () =>
          session.send(text, {
            signal: turn.signal,
            context: projectContext,
            model: effectiveModel ?? undefined,
            scriptEpisodeId: parsed.data.context?.scriptEpisodeId,
          }),
        );
        persistTurn();
        persistUsage();
        if (transcriptPersistence.snapshot().turn?.state === "waiting_input") {
          transcriptPersistence.flush();
        } else {
          transcriptPersistence.finish({ state: "completed", finishedAt: Date.now() });
        }
        writeAgentTurnFinish(writer, state, db, projectId, effectiveModel ?? undefined);
        // Capture has persisted the documents; settle their live streams so
        // panels swap from the stream buffer to the committed content.
        docBridge.finishAll();
        auditTurn.finalizeStreamedText();
        auditOwner.closeTrace(auditTrace, { status: "completed" });
      } catch (err) {
        persistTurn();
        persistUsage();
        // Flush whatever streamed before the failure so truncated/aborted
        // output is never lost.
        auditTurn.finalizeStreamedText();
        if (isAbortError(err)) {
          const reason = turn.signal.reason;
          const cancelled =
            reason instanceof Error && /cancelled/i.test(`${reason.name} ${reason.message}`);
          transcriptPersistence.finish({
            state: cancelled ? "cancelled" : "interrupted",
            finishedAt: Date.now(),
          });
          // A superseded/cancelled turn still leaves whatever it wrote; settle.
          docBridge.finishAll();
          storyboardBridge.failAll("turn_interrupted");
          auditOwner.closeTrace(auditTrace, {
            status: cancelled ? "cancelled" : "interrupted",
          });
        } else {
          transcriptPersistence.finish({
            state: "failed",
            finishedAt: Date.now(),
            error: err instanceof Error ? err.message : "agent_error",
          });
          docBridge.failAll(err instanceof Error ? err.message : "agent_error");
          storyboardBridge.failAll(err instanceof Error ? err.message : "agent_error");
          auditOwner.closeTrace(auditTrace, {
            status: "failed",
            error: err instanceof Error ? err.message : "agent_error",
          });
          throw err;
        }
      } finally {
        transcriptPersistence.flush();
        unsubscribe();
        unsubscribeAudit();
        // Safety net: if no branch closed the trace, mark it interrupted so it
        // never lingers as "running".
        auditOwner.closeTrace(auditTrace, { status: "interrupted" });
        agentTurnRegistry.finish(projectId, session.sessionId, turn);
        idle.touch();
        release();
      }
    },
    onError(error) {
      return error instanceof Error ? error.message : "agent_error";
    },
  });
}

/**
 * Re-attach to an in-flight turn (AI SDK `experimental_resume()` → GET
 * `?chatId=<sessionId>`). Replays the events already buffered for the active
 * turn, then tails new ones until it settles, so a client that navigated away
 * and back resumes real streaming instead of a stale polled snapshot.
 *
 * When no turn is active it returns an empty (immediately closing) data stream
 * — the resuming client treats that as "nothing to resume" and keeps the
 * committed history it already loaded.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const sessionId = new URL(req.url).searchParams.get("chatId");
  const turn = sessionId ? agentTurnRegistry.attach(projectId, sessionId) : null;
  if (!sessionId || !turn) {
    // A body is required (the SDK rejects an empty response), so return a
    // valid data stream that closes right away.
    return createDataStreamResponse({ execute() {} });
  }

  const { db } = serverContext();
  let session: ReturnType<typeof getAgentSession>["session"];
  try {
    ({ session } = getAgentSession(projectId, sessionId));
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }

  return createDataStreamResponse({
    async execute(writer) {
      const state = createAgentStreamWriterState();
      // `cursor` walks the live, growing events buffer. Subscribing BEFORE the
      // first flush guarantees no event recorded after the snapshot is missed;
      // the cursor makes every flush idempotent so overlap can't duplicate.
      let cursor = 0;
      const flush = () => {
        for (; cursor < turn.events.length; cursor++) {
          const event = turn.events[cursor];
          if (event) writeAgentStreamEvent(writer, event, state, { projectId, sessionId });
        }
      };
      const unsubscribe = session.subscribe(() => flush());

      // Stop holding the stream open if the resuming client disconnects.
      let onDisconnect!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        onDisconnect = resolve;
        if (req.signal.aborted) resolve();
        else req.signal.addEventListener("abort", onDisconnect, { once: true });
      });

      try {
        flush(); // replay everything buffered so far
        await Promise.race([turn.settled.catch(() => {}), disconnected]);
        flush(); // catch any final events emitted before settle
        if (!req.signal.aborted) writeAgentTurnFinish(writer, state, db, projectId);
      } finally {
        unsubscribe();
        req.signal.removeEventListener("abort", onDisconnect);
      }
    },
    onError(error) {
      return error instanceof Error ? error.message : "agent_error";
    },
  });
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(_req.url);
  const sessionId = url.searchParams.get("sessionId");
  if (!sessionId) {
    return NextResponse.json({ error: "session_id_required" }, { status: 400 });
  }
  agentTurnRegistry.cancel(projectId, sessionId);
  return NextResponse.json({ ok: true });
}

/** Enabled skill names for the audit "available vs invoked" diff; never throws. */
function safeListSkillNames(): string[] {
  try {
    return listSkills()
      .filter((s) => s.enabled !== false)
      .map((s) => s.name);
  } catch {
    return [];
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  return err instanceof Error && /abort/i.test(err.name + err.message);
}

/** Resolve @-mentions and persist attachments, producing the final agent input. */
function buildAgentMessage(
  db: MarkArtLandDb,
  projectId: string,
  content: string,
  attachments: z.infer<typeof Attachment>[],
): { text: string; transcriptAttachments: z.infer<typeof Attachment>[] } {
  const sections: string[] = [];
  const transcriptAttachments: z.infer<typeof Attachment>[] = [];

  const referenced = resolveMentions(db, projectId, content);
  if (referenced) sections.push(referenced);

  if (attachments.length > 0) {
    const dir = dataPath("projects", projectId, "uploads");
    mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    for (const att of attachments) {
      const name = (att.name ?? "attachment").replace(/[^\w.\-]/g, "_");
      const kind = att.contentType ?? "application/octet-stream";
      const dataUrl = /^data:([^;]*);base64,(.*)$/s.exec(att.url);
      let storedUrl = att.url;
      if (dataUrl?.[2]) {
        const path = join(dir, `${Date.now()}-${name}`);
        writeFileSync(path, Buffer.from(dataUrl[2], "base64"));
        storedUrl = toDataRef(path);
        lines.push(`- ${name} (${kind}) saved at: ${storedUrl}`);
      } else {
        lines.push(`- ${name} (${kind}): ${att.url}`);
      }
      transcriptAttachments.push({
        ...(att.name ? { name: att.name } : {}),
        ...(att.contentType ? { contentType: att.contentType } : {}),
        url: storedUrl,
      });
    }
    sections.push(`[User attachments]\n${lines.join("\n")}`);
  }

  sections.push(content);
  return { text: sections.join("\n\n"), transcriptAttachments };
}

const MENTION_RE = /@\[(chapter|workspace|asset):([^\]]+)\]/g;
const MENTION_CONTENT_LIMIT = 6000;

function resolveMentions(db: MarkArtLandDb, projectId: string, content: string): string | null {
  const blocks: string[] = [];
  for (const match of content.matchAll(MENTION_RE)) {
    const [, kind, rawName] = match;
    const name = (rawName ?? "").trim();
    if (!kind || !name) continue;
    const body = lookupMention(db, projectId, kind, name);
    if (body) blocks.push(`### ${kind}: ${name}\n${clip(body)}`);
  }
  if (blocks.length === 0) return null;
  return `[Referenced materials — provided by the user via @-mentions]\n${blocks.join("\n\n")}`;
}

function lookupMention(
  db: MarkArtLandDb,
  projectId: string,
  kind: string,
  name: string,
): string | null {
  switch (kind) {
    case "chapter": {
      const row = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.projectId, projectId), like(chapters.title, `%${name}%`)))
        .get();
      return row ? row.content : null;
    }
    case "workspace": {
      const script = db
        .select()
        .from(scriptWorkspaces)
        .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, name)))
        .get();
      if (script) return script.content;
      // Episode script by name, e.g. @[workspace:作品 EP03：标题]
      const episode = db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), like(scriptEpisodes.name, `%${name}%`)))
        .get();
      if (episode) return episode.content;
      // Episode production workspace by kind — most recently updated EP wins.
      const production = db
        .select()
        .from(episodeProductionWorkspaces)
        .where(
          and(
            eq(episodeProductionWorkspaces.projectId, projectId),
            eq(episodeProductionWorkspaces.kind, name),
          ),
        )
        .orderBy(desc(episodeProductionWorkspaces.updatedAt))
        .get();
      return production ? production.content : null;
    }
    case "asset": {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), like(assets.name, `%${name}%`)))
        .get();
      return row ? `${row.description}\n\nPrompt: ${row.prompt}` : null;
    }
    default:
      return null;
  }
}

function clip(text: string): string {
  return text.length > MENTION_CONTENT_LIMIT ? `${text.slice(0, MENTION_CONTENT_LIMIT)}…` : text;
}
