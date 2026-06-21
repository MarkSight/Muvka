import type { ToolCall } from "@markartland/agent";
import { CAPTURED_TAGS, type CapturedTag } from "@markartland/shared";
import { inferEpisodeCaptureRef } from "./agentCapture";
import {
  type GenerationStreamRegistry,
  generationStream,
  generationStreamKey,
} from "./generationStream";

/**
 * Bridges the agent's *in-progress* tagged-block output into the generation
 * stream registry so destination panels (skeleton, adaptation strategy, episode
 * scripts, shooting plans) reveal the document live — not only after the turn's
 * end-of-message capture (`captureStructured`) runs. Token deltas already stream
 * into the chat; this mirrors them into the doc's own surface.
 *
 * Unlike {@link extractTaggedBlocks}, which only matches *closed* `<tag>…</tag>`
 * blocks, this detects a tag the moment its opening appears and streams the
 * growing inner text until the closing tag (or turn end). It is best-effort
 * live feedback; the DB write still comes from the authoritative capture.
 */
export interface AgentDocStreamContext {
  projectId: string;
  /** the user's message this turn — used to infer the target episode */
  userText?: string;
  /** the episode the production surface currently has selected */
  surfaceScriptEpisodeId?: string;
}

interface LiveBlock {
  attrs: Record<string, string>;
  content: string;
  closed: boolean;
}

export function createAgentDocStreamBridge(
  ctx: AgentDocStreamContext,
  registry: GenerationStreamRegistry = generationStream,
) {
  // key → length of inner text already published, so each feed appends only the
  // newly-arrived characters.
  const published = new Map<string, number>();
  const toolCalls = new Map<string, string>();

  function publish(key: string, content: string): void {
    if (!published.has(key)) {
      registry.begin(ctx.projectId, key);
      published.set(key, 0);
    }
    const sent = published.get(key) ?? 0;
    if (content.length <= sent) return;
    registry.appendText(ctx.projectId, key, content.slice(sent));
    published.set(key, content.length);
  }

  return {
    /**
     * Feed the cumulative assistant text for the turn so far. This runs inside
     * the session's (un-isolated) emit loop, so it must never throw — a failure
     * to mirror a document must not corrupt the chat turn.
     */
    feed(fullAssistantText: string): void {
      // No tag can exist without a "<"; skip the scan for plain prose so a long
      // chat turn doesn't pay an O(n²) rescan per delta.
      if (!fullAssistantText.includes("<")) return;
      try {
        // Last block per key wins (a re-emitted/edited block supersedes earlier).
        const latest = new Map<string, string>();
        for (const tag of CAPTURED_TAGS) {
          for (const block of extractLiveBlocks(fullAssistantText, tag)) {
            const key = streamKeyForBlock(tag, block.attrs, ctx);
            if (key) latest.set(key, block.content.trimStart());
          }
        }
        for (const [key, content] of latest) publish(key, content);
      } catch (err) {
        console.error("agent doc stream bridge feed failed:", err);
      }
    },

    /**
     * Skills often persist the document through `write_project_state` before
     * their final XML confirmation. Mirror that structured write immediately so
     * panels are not blank when the model omits or delays the tagged restatement.
     */
    feedToolCall(call: ToolCall): void {
      if (call.name !== "write_project_state") return;
      try {
        const write = streamWriteForToolCall(call, ctx);
        if (!write) return;
        publish(write.key, write.content);
        toolCalls.set(call.id, write.key);
      } catch (err) {
        console.error("agent doc stream bridge tool_call failed:", err);
      }
    },

    settleToolResult(callId: string, result: unknown): void {
      const key = toolCalls.get(callId);
      if (!key) return;
      toolCalls.delete(callId);
      try {
        const error = toolResultError(result);
        if (error) registry.fail(ctx.projectId, key, error);
        else registry.finish(ctx.projectId, key);
      } catch (err) {
        console.error("agent doc stream bridge tool_result failed:", err);
      }
    },

    /** Settle every doc stream opened this turn (the end-of-turn capture wrote them). */
    finishAll(): void {
      for (const key of published.keys()) {
        try {
          registry.finish(ctx.projectId, key);
        } catch {
          /* best-effort */
        }
      }
    },

    /** Fail every doc stream opened this turn (turn aborted/errored). */
    failAll(reason: string): void {
      for (const key of published.keys()) {
        try {
          registry.fail(ctx.projectId, key, reason);
        } catch {
          /* best-effort */
        }
      }
      toolCalls.clear();
    },
  };
}

export function streamWriteForToolCall(
  call: ToolCall,
  ctx: AgentDocStreamContext,
): { key: string; content: string } | null {
  if (call.name !== "write_project_state") return null;
  const kind = stringField(call.arguments.kind);
  const data = objectField(call.arguments.data);
  if (!kind || !data) return null;

  if (kind === "script_workspace") {
    const workspaceKind = stringField(data.kind);
    const content = stringField(data.content);
    if (!content) return null;
    if (workspaceKind === "skeleton") {
      return { key: generationStreamKey.skeleton(ctx.projectId), content };
    }
    if (workspaceKind === "strategy") {
      return { key: generationStreamKey.strategy(ctx.projectId), content };
    }
  }

  if (kind === "script_episode") {
    const content = stringField(data.content);
    if (!content) return null;
    const ref =
      stringField(data.id) ||
      stringField(data.scriptEpisodeId) ||
      ctx.surfaceScriptEpisodeId ||
      (typeof data.episode === "number" && Number.isFinite(data.episode)
        ? `ep#${data.episode}`
        : "surface");
    return { key: generationStreamKey.episodeScript(ref), content };
  }

  if (kind === "episode_production_workspace") {
    const workspaceKind = stringField(data.kind);
    const content = stringField(data.content);
    if (workspaceKind !== "shooting_plan" || !content) return null;
    const ref = stringField(data.scriptEpisodeId) || ctx.surfaceScriptEpisodeId || "surface";
    return { key: generationStreamKey.shootingPlan(ref), content };
  }

  return null;
}

/** Map a captured tag + its opening attributes to a registry stream key. */
export function streamKeyForBlock(
  tag: CapturedTag,
  attrs: Record<string, string>,
  ctx: AgentDocStreamContext,
): string | null {
  switch (tag) {
    case "storySkeleton":
      return generationStreamKey.skeleton(ctx.projectId);
    case "adaptationStrategy":
      return generationStreamKey.strategy(ctx.projectId);
    case "scriptItem":
      return generationStreamKey.episodeScript(episodeRefKey(attrs, ctx));
    case "scriptPlan":
      return generationStreamKey.shootingPlan(episodeRefKey(attrs, ctx));
    default:
      return null;
  }
}

/**
 * A stable per-episode key fragment: the explicit episode id when known,
 * otherwise an inferred episode number (`ep#3`) or the production surface's
 * selection. A panel for a not-yet-persisted episode subscribes to the same
 * inferred fragment.
 */
function episodeRefKey(attrs: Record<string, string>, ctx: AgentDocStreamContext): string {
  const ref = inferEpisodeCaptureRef(attrs, ctx.userText, ctx.surfaceScriptEpisodeId);
  if (ref.scriptEpisodeId) return ref.scriptEpisodeId;
  if (ref.episode) return `ep#${ref.episode}`;
  return "surface";
}

/**
 * Every occurrence of `<tag …>` in `text`, with its inner content up to the
 * matching `</tag>` (or end of text when still streaming) and whether it closed.
 */
export function extractLiveBlocks(text: string, tag: string): LiveBlock[] {
  const out: LiveBlock[] = [];
  const open = new RegExp(`<${tag}(\\s[^>]*)?>`, "g");
  const closeTag = `</${tag}>`;
  let match: RegExpExecArray | null = open.exec(text);
  while (match) {
    const contentStart = match.index + match[0].length;
    const closeIdx = text.indexOf(closeTag, contentStart);
    const closed = closeIdx !== -1;
    out.push({
      attrs: parseTagAttrs(match[1] ?? ""),
      content: closed ? text.slice(contentStart, closeIdx) : text.slice(contentStart),
      closed,
    });
    open.lastIndex = closed ? closeIdx + closeTag.length : text.length;
    match = open.exec(text);
  }
  return out;
}

function parseTagAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null = re.exec(raw);
  while (m) {
    const key = m[1];
    if (key) attrs[key] = (m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]) ?? "";
    m = re.exec(raw);
  }
  return attrs;
}

function objectField(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toolResultError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const maybe = result as { error?: unknown; ok?: unknown };
  if (typeof maybe.error === "string" && maybe.error.trim()) return maybe.error;
  if (maybe.ok === false) return "write_project_state_failed";
  return null;
}
