import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentSession, saveAgentSession } from "@/lib/server/agent";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { defaultTextModelName } from "@/lib/server/llm";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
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
import { estimateTextCost } from "@markartland/providers";
import { collectProjectChanges } from "@markartland/shared";
import { createDataStreamResponse, formatDataStreamPart } from "ai";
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
  /** per-chat text-model override (encoded "provider::model"); falls back to the project default */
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

/** Tools whose results change structured page state → the panel re-syncs. */
const SYNC_TOOLS = new Set(["write_project_state", "create_generation_task", "invoke_skill"]);

/**
 * One in-flight turn per project: a new message aborts
 * the previous turn, and an explicit DELETE cancels the current server-side
 * loop. Browser stream disconnects are deliberately ignored so navigation or
 * panel switching cannot roll back the just-submitted message. `settled` lets
 * the next turn wait until the previous turn has fully unwound before it
 * touches the shared session.
 */
const activeTurns = new Map<string, { controller: AbortController; settled: Promise<void> }>();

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
  const text = buildAgentMessage(db, projectId, last.content, last.experimental_attachments ?? []);
  const projectContext = buildProjectAgentTurnContext(db, projectId, parsed.data.context);

  const { session, idle } = getAgentSession(projectId, parsed.data.sessionId);
  const totals = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  return createDataStreamResponse({
    async execute(writer) {
      // A new message aborts the previous in-flight turn for this project.
      // Request disconnects are not cancellation: switching pages/windows
      // closes the stream, but the agent turn should still finish and persist.
      const previous = activeTurns.get(projectId);
      previous?.controller.abort();
      const turn = new AbortController();
      let release!: () => void;
      const settled = new Promise<void>((resolve) => {
        release = resolve;
      });
      activeTurns.set(projectId, { controller: turn, settled });

      // The session is shared per project — wait for the aborted turn's
      // rollback to finish before starting ours, or both histories corrupt.
      await previous?.settled.catch(() => {});
      if (turn.signal.aborted) {
        release();
        return;
      }
      // The stream may be gone (stop/disconnect) while the loop still emits
      // events — a throwing writer must never break the agent loop itself.
      const safeWrite = (fn: () => void) => {
        try {
          fn();
        } catch {
          /* stream closed */
        }
      };
      const callNames = new Map<string, string>();
      let persisted = false;
      const persistTurn = () => {
        if (persisted) return;
        saveAgentSession(projectId, session.sessionId, {
          makeActive: true,
          firstUserText: last.content,
        });
        persisted = true;
      };
      const handler = (event: Parameters<NonNullable<typeof session.onEvent>>[0]) => {
        switch (event.type) {
          case "turn_started":
            persistTurn();
            safeWrite(() =>
              writer.writeData({
                type: "sync",
                changes: [{ domain: "agent_history", projectId, objectId: session.sessionId }],
              } as any),
            );
            break;
          case "assistant_delta":
            safeWrite(() => writer.write(formatDataStreamPart("text", event.text)));
            break;
          case "assistant_text":
            safeWrite(() => writer.write(formatDataStreamPart("text", event.text)));
            break;
          case "reasoning_delta":
            safeWrite(() => writer.write(formatDataStreamPart("reasoning", event.text)));
            break;
          case "tool_call":
            callNames.set(event.call.id, event.call.name);
            safeWrite(() =>
              writer.write(
                formatDataStreamPart("tool_call", {
                  toolCallId: event.call.id,
                  toolName: event.call.name,
                  args: event.call.arguments,
                }),
              ),
            );
            break;
          case "tool_result": {
            safeWrite(() =>
              writer.write(
                formatDataStreamPart("tool_result", {
                  toolCallId: event.callId,
                  result: truncateResult(event.result),
                }),
              ),
            );
            break;
          }
          case "usage":
            totals.promptTokens += event.usage.promptTokens || 0;
            totals.completionTokens += event.usage.completionTokens || 0;
            totals.cacheReadTokens += event.usage.cacheReadTokens ?? 0;
            totals.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0;
            break;
          case "state_changed":
            safeWrite(() => writer.writeData({ type: "sync", changes: event.changes } as any));
            break;
          case "user_question":
            safeWrite(() =>
              writer.writeData({ type: "user_question", question: event.question } as any),
            );
            break;
          default:
            break;
        }
        // Any state-writing tool finished → tell the page to re-pull content.
        if (event.type === "tool_result") {
          const name = callNames.get(event.callId);
          if (name && SYNC_TOOLS.has(name)) {
            const changes = collectProjectChanges(event.result);
            safeWrite(() => writer.writeData({ type: "sync", tool: name, changes } as any));
          }
        }
      };
      session.onEvent = handler;

      try {
        await session.send(text, {
          signal: turn.signal,
          context: projectContext,
          model: parsed.data.model ?? undefined,
        });
        persistTurn();
        const model = parsed.data.model || defaultTextModelName(db, projectId) || "";
        const { costUsd } = estimateTextCost(model, totals);
        safeWrite(() =>
          writer.writeMessageAnnotation({
            type: "usage",
            ...totals,
            totalTokens: totals.promptTokens + totals.completionTokens + totals.cacheWriteTokens,
            cacheHit: totals.cacheReadTokens > 0,
            costUsd,
          }),
        );
        safeWrite(() =>
          writer.write(
            formatDataStreamPart("finish_message", {
              finishReason: "stop",
              usage: {
                promptTokens: totals.promptTokens,
                completionTokens: totals.completionTokens,
              },
            }),
          ),
        );
      } catch (err) {
        // Partial turns are durable: the session removes incomplete internal
        // protocol details while retaining visible user/assistant content.
        persistTurn();
        if (!isAbortError(err)) throw err;
      } finally {
        release();
        // A newer turn may already own the session — never clear its handler.
        if (session.onEvent === handler) session.onEvent = undefined;
        if (activeTurns.get(projectId)?.controller === turn) activeTurns.delete(projectId);
        idle.touch();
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

  activeTurns.get(projectId)?.controller.abort();
  return NextResponse.json({ ok: true });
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
): string {
  const sections: string[] = [];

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
      if (dataUrl?.[2]) {
        const path = join(dir, `${Date.now()}-${name}`);
        writeFileSync(path, Buffer.from(dataUrl[2], "base64"));
        lines.push(`- ${name} (${kind}) saved at: ${toDataRef(path)}`);
      } else {
        lines.push(`- ${name} (${kind}): ${att.url}`);
      }
    }
    sections.push(`[User attachments]\n${lines.join("\n")}`);
  }

  sections.push(content);
  return sections.join("\n\n");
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

function truncateResult(result: unknown): unknown {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text && text.length > 2000) return `${text.slice(0, 2000)}… (truncated)`;
  return result;
}
