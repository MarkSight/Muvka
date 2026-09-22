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
import { extractDecisionCandidatesFromPersistedTurn } from "@/lib/server/agentDecisionExtraction";
import { createAgentDocStreamBridge } from "@/lib/server/agentDocStream";
import { resolveAgentMentionReferences } from "@/lib/server/agentReferenceInputs";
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
import {
  buildRecordingLlmClient,
  defaultTextModelName,
  resolveTextModelCandidate,
} from "@/lib/server/llm";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { resolveProviderFileReference } from "@/lib/server/providerReferences";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { ResourceBudgetError, decodeBase64WithinBudget } from "@/lib/server/resourceBudget";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { listSkills } from "@/lib/server/skills";
import {
  type AgentMessageFile,
  type SessionEvent,
  type WorkflowSurface,
  normalizeSdkErrorCode,
} from "@markartland/agent";
import { dataPath, toDataRef } from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import { MAX_AGENT_ATTACHMENTS, MAX_AGENT_ATTACHMENT_BYTES } from "@markartland/shared";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

export const maxDuration = 600;

const Attachment = z.object({
  name: z.string().optional(),
  contentType: z.string().optional(),
  url: z.string(),
});

/**
 * v5 UI messages arrive as part arrays: text parts carry the prompt, file
 * parts carry attachments (data URLs). Unknown part types are ignored.
 */
const IncomingMessage = z.object({
  role: z.string(),
  parts: z
    .array(z.object({ type: z.string() }).passthrough())
    .max(64)
    .default([]),
});

const Body = z.object({
  messages: z.array(IncomingMessage).min(1).max(100),
  /** per-conversation text-model override (encoded "provider::model"); when absent the single global default is used */
  model: z.string().nullable().optional(),
  /** per-turn reasoning effort override; provider-default clears it */
  effort: z.string().optional(),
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
  workflow_route: "persist",
  skill_started: "ignore",
  flow_guard: "persist",
  assistant_delta: "serialize",
  assistant_text: "serialize",
  reasoning_delta: "serialize",
  tool_call: "serialize",
  tool_result: "serialize",
  approval: "serialize",
  usage: "buffer",
  state_changed: "serialize",
  user_question: "serialize",
  compressed: "ignore",
  prewarmed: "ignore",
};

function workflowSurfaceFromStage(stage: string | undefined): WorkflowSurface | undefined {
  if (
    stage === "novel" ||
    stage === "script" ||
    stage === "production" ||
    stage === "assets" ||
    stage === "canvas" ||
    stage === "tasks"
  ) {
    return stage;
  }
  return undefined;
}

/**
 * Streaming agent turn in the AI SDK data-stream protocol: reasoning and text
 * arrive as deltas, tool rounds as tool-call/result parts, plus `sync` data
 * items so the host page refreshes structured content the agent touched.
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(req, API_MUTATION_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const last = [...parsed.data.messages].reverse().find((m) => m.role === "user");
  const lastText = last ? messageText(last.parts) : "";
  const lastAttachments = last ? messageAttachments(last.parts) : [];
  if (lastAttachments.length > MAX_AGENT_ATTACHMENTS) {
    return NextResponse.json({ error: "too_many_attachments" }, { status: 413 });
  }
  if (!lastText.trim() && lastAttachments.length === 0) {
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
  let builtMessage: Awaited<ReturnType<typeof buildAgentMessage>>;
  try {
    builtMessage = await buildAgentMessage(
      db,
      projectId,
      lastText,
      lastAttachments,
      effectiveModel,
    );
  } catch (error) {
    if (error instanceof ResourceBudgetError) {
      return NextResponse.json({ error: error.code, resource: error.resource }, { status: 413 });
    }
    throw error;
  }
  const { text, transcriptAttachments, agentFiles } = builtMessage;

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

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start" });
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
      const turnId = `${session.sessionId}:${activeTurn.startedAt}`;
      const recallOperationId = `${turnId}:recall`;
      const projectContext = buildProjectAgentTurnContext(db, projectId, parsed.data.context, {
        operation: {
          actor: "user",
          source: "api",
          operationId: recallOperationId,
        },
        sessionId: session.sessionId,
        ...(parsed.data.context?.scriptEpisodeId
          ? { episodeId: parsed.data.context.scriptEpisodeId }
          : {}),
      });
      if (!projectContext.ok) {
        writer.write({
          type: "data-agent_recall",
          transient: true,
          data: {
            status: "failed",
            operationId: recallOperationId,
            turnId,
            code: projectContext.code,
            retryable: projectContext.retryable,
          },
        });
        console.error(
          `[agent-recall] operation=${recallOperationId} code=${projectContext.code} retryable=${projectContext.retryable}`,
        );
        agentTurnRegistry.finish(projectId, session.sessionId, turn);
        release();
        return;
      }
      writer.write({
        type: "data-agent_recall",
        transient: true,
        data: {
          status: "ready",
          operationId: recallOperationId,
          turnId,
          tokenBudget: projectContext.value.recall.tokenBudget,
          estimatedTokens: projectContext.value.recall.estimatedTokens,
          truncatedCount: projectContext.value.recall.truncatedCount,
          unavailableCount: projectContext.value.recall.unavailableCount,
          counts: projectContext.value.recall.counts,
          archiveState: projectContext.value.recall.archiveState,
          sources: projectContext.value.recall.entries.map((entry) => ({
            source: entry.source,
            sourceId: entry.sourceId,
            sourceLabel: entry.sourceLabel,
            estimatedTokens: entry.estimatedTokens,
          })),
        },
      });
      // Open the audit trace for this turn. Everything the turn does (model
      // rounds via llm.ts, state reads/writes via the audited state access, and
      // the session events below) funnels into this single traceId.
      const auditTrace = auditOwner.openTrace({
        kind: "chat_turn",
        projectId,
        sessionId: session.sessionId,
        userText: lastText,
        model: effectiveModel ?? undefined,
        skillsAvailable: safeListSkillNames(),
      });
      const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
      const unsubscribeAudit = session.subscribe(auditTurn.listener);

      const state = createAgentStreamWriterState();
      const persistTurn = () => {
        saveAgentSession(projectId, session.sessionId, {
          makeActive: true,
          firstUserText: lastText,
        });
      };
      persistTurn();
      const transcript = beginAgentTranscriptTurn(
        loadAgentTranscript(projectId, session.sessionId, session.visibleHistory()),
        {
          turnId,
          content: lastText,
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
            console.error("[agent-stream] agent transcript persistence failed:", error);
          }
        },
      });
      transcriptPersistence.flush();
      // Mirror in-progress tagged documents into their destination panels.
      const docBridge = createAgentDocStreamBridge({
        projectId,
        userText: lastText,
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
            console.error("[agent-stream] ensureEpisodeSkeleton failed:", err);
            return null;
          }
        },
        // For episodes that already exist in a prior turn, translate ep#N to
        // the real id without creating anything.
        onResolveEpisode: (episode) => {
          try {
            return resolveEpisodeId(projectId, episode);
          } catch (err) {
            console.error("[agent-stream] resolveEpisodeId failed:", err);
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
          // The doc-stream mirror is best-effort: never let it break a turn.
          try {
            docBridge.feed(assistantText);
          } catch (err) {
            console.error("[agent-stream] agent doc stream bridge failed:", err);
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
            context: projectContext.value.text,
            files: agentFiles,
            model: effectiveModel ?? undefined,
            effort: parsed.data.effort,
            surface: workflowSurfaceFromStage(parsed.data.context?.stage),
            scriptEpisodeId: parsed.data.context?.scriptEpisodeId,
            turnId,
          }),
        );
        persistTurn();
        persistUsage();
        if (transcriptPersistence.snapshot().turn?.state === "waiting_input") {
          transcriptPersistence.flush();
        } else {
          transcriptPersistence.finish({ state: "completed", finishedAt: Date.now() });
          const completedTranscript = transcriptPersistence.snapshot();
          const completedTail = completedTranscript.messages.at(-1);
          const persistedAssistantText =
            completedTail?.role === "assistant" ? completedTail.content : "";
          triggerDecisionCandidateExtraction({
            db,
            projectId,
            sessionId: session.sessionId,
            turnId,
            userText: lastText,
            assistantText: persistedAssistantText,
            model: effectiveModel,
          });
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
          // B1: stable error code so the UI can distinguish "user cancelled"
          // from "timed out" / "provider error" — aborted turns are always
          // `cancelled` (normalizeSdkErrorCode prioritises the abort signal).
          const errorCode = normalizeSdkErrorCode(err, true);
          transcriptPersistence.finish({
            state: cancelled ? "cancelled" : "interrupted",
            finishedAt: Date.now(),
            errorCode,
          });
          // A superseded/cancelled turn still leaves whatever it wrote; settle.
          docBridge.finishAll();
          storyboardBridge.failAll("turn_interrupted");
          auditOwner.closeTrace(auditTrace, {
            status: cancelled ? "cancelled" : "interrupted",
          });
        } else {
          const errorMessage = err instanceof Error ? err.message : "agent_error";
          const errorCode = normalizeSdkErrorCode(err, false);
          transcriptPersistence.finish({
            state: "failed",
            finishedAt: Date.now(),
            error: errorMessage,
            errorCode,
          });
          docBridge.failAll(errorMessage);
          storyboardBridge.failAll(errorMessage);
          auditOwner.closeTrace(auditTrace, {
            status: "failed",
            error: errorMessage,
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
  return createUIMessageStreamResponse({ stream });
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
    // v5 resume contract: 204 No Content tells the client there is nothing to
    // resume, so it keeps the committed history it already loaded.
    return new Response(null, { status: 204 });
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

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start" });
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
  return createUIMessageStreamResponse({ stream });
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

/**
 * Starts the isolated candidate extractor only after the caller has synchronously persisted the
 * completed transcript snapshot. This observer is deliberately detached: provider/parser/storage
 * failures remain retryable extraction outcomes and can never turn a completed chat turn into a
 * failed one.
 */
function triggerDecisionCandidateExtraction(input: {
  db: MarkArtLandDb;
  projectId: string;
  sessionId: string;
  turnId: string;
  userText: string;
  assistantText: string;
  model: string;
}): void {
  const operationId = `${input.turnId}:decision-extraction`;
  void extractDecisionCandidatesFromPersistedTurn(
    input.db,
    buildRecordingLlmClient(input.db, input.projectId, "agent_decision_extraction"),
    {
      projectId: input.projectId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      state: "completed",
      userText: input.userText,
      assistantText: input.assistantText,
      operationId,
      model: input.model,
    },
  )
    .then((result) => {
      if (!result.ok) {
        console.error(
          `[agent-decision-extraction] operation=${operationId} code=${result.code} retryable=${result.retryable}`,
        );
      }
    })
    .catch((error: unknown) => {
      const errorName = error instanceof Error ? error.name : "unknown";
      console.error(
        `[agent-decision-extraction] operation=${operationId} code=unexpected_error retryable=true error=${errorName}`,
      );
    });
}

/** Concatenated text of a v5 UI message's text parts. */
function messageText(parts: { type: string }[]): string {
  return parts
    .filter((part): part is { type: "text"; text: string } => {
      return part.type === "text" && typeof (part as { text?: unknown }).text === "string";
    })
    .map((part) => part.text)
    .join("");
}

/** File parts of a v5 UI message, mapped to the transcript attachment shape. */
function messageAttachments(parts: { type: string }[]): z.infer<typeof Attachment>[] {
  const attachments: z.infer<typeof Attachment>[] = [];
  for (const part of parts) {
    if (part.type !== "file") continue;
    const file = part as { url?: unknown; filename?: unknown; mediaType?: unknown };
    if (typeof file.url !== "string") continue;
    attachments.push({
      ...(typeof file.filename === "string" ? { name: file.filename } : {}),
      ...(typeof file.mediaType === "string" ? { contentType: file.mediaType } : {}),
      url: file.url,
    });
  }
  return attachments;
}

/** Resolve @-mentions and persist attachments, producing the final agent input. */
async function buildAgentMessage(
  db: MarkArtLandDb,
  projectId: string,
  content: string,
  attachments: z.infer<typeof Attachment>[],
  modelRef: string | undefined,
): Promise<{
  text: string;
  transcriptAttachments: z.infer<typeof Attachment>[];
  agentFiles: AgentMessageFile[];
}> {
  const sections: string[] = [];
  const transcriptAttachments: z.infer<typeof Attachment>[] = [];
  const agentFiles: AgentMessageFile[] = [];
  const model = resolveProviderReferenceModel(
    db,
    resolveOwnerIdForProject(db, projectId),
    modelRef,
  );

  const referenced = resolveAgentMentionReferences(db, projectId, content);
  if (referenced.text) sections.push(referenced.text);
  for (const ref of referenced.files) {
    const filePart = await resolveAgentAttachmentFile(
      db,
      ref.localRef,
      ref.filename,
      ref.mediaType,
      model,
      ref.sourceKind,
      ref.sourceId,
    );
    if (filePart) agentFiles.push(filePart);
  }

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
        const bytes = decodeBase64WithinBudget(
          dataUrl[2],
          MAX_AGENT_ATTACHMENT_BYTES,
          "agent_attachment",
        );
        writeFileSync(path, bytes, { mode: 0o600 });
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
      const filePart = await resolveAgentAttachmentFile(db, storedUrl, name, kind, model);
      if (filePart) agentFiles.push(filePart);
    }
    sections.push(`[User attachments]\n${lines.join("\n")}`);
  }

  sections.push(content);
  return { text: sections.join("\n\n"), transcriptAttachments, agentFiles };
}

function resolveProviderReferenceModel(
  db: MarkArtLandDb,
  ownerId: string | null,
  modelRef: string | undefined,
) {
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...hydrateProviderConfig(entry.config),
    lastTestAt: null,
    lastTestOk: null,
  }));
  // Per-owner definitions (D-005): attachment uploads must resolve the same
  // provider/model the turn will actually run on, including a personal one.
  return resolveTextModelCandidate(configs, visibleProviderDefinitions(db, ownerId), modelRef);
}

async function resolveAgentAttachmentFile(
  db: MarkArtLandDb,
  localRef: string,
  filename: string,
  mediaType: string,
  model: ReturnType<typeof resolveProviderReferenceModel>,
  sourceKind = "agent_attachment",
  sourceId = "",
): Promise<AgentMessageFile | null> {
  if (!model) return null;
  const result = await resolveProviderFileReference({
    db,
    localRef,
    filename,
    mediaType,
    providerDef: model.def,
    providerConfig: model.config,
    modelName: model.modelName,
    sourceKind,
    sourceId,
  });
  switch (result.mode) {
    case "provider_reference":
      return {
        mediaType: result.mediaType,
        filename: result.filename,
        providerReference: result.providerReference,
      };
    case "inline":
      return {
        mediaType: result.mediaType,
        filename: result.filename,
        data: result.data,
      };
    default:
      return null;
  }
}
