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
  /**
   * Called the first time a `<scriptItem>` opening tag for a previously-unseen
   * episode number is detected during streaming. The bridge calls this
   * synchronously (SQLite writes are sync) so it can immediately use the real
   * DB row id as the stream key — instead of the inferred `ep#N` placeholder.
   *
   * Returning `null` / throwing is safe: the bridge falls back to `ep#N`.
   */
  onEpisodeNeeded?: (episode: number) => string | null;
  /**
   * Resolve an existing episode by number without creating a new row. Used to
   * translate `ep#N` → real DB id when the EP was created in a prior turn.
   * Returning `null` falls back to the `ep#N` placeholder key.
   */
  onResolveEpisode?: (episode: number) => string | null;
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

  /**
   * ep#N → real DB episode id, populated as soon as the bridge encounters a
   * <scriptItem> tag for that episode number. Allows subsequent scriptPlan /
   * write_storyboard_rows references to use the real id as the stream key so
   * Production-page panels can subscribe by real id.
   */
  const epIdCache = new Map<number, string>();

  /**
   * Resolve `ep#N` to a real DB id using the cache first, then the
   * `onResolveEpisode` callback (looks up an existing row), and finally
   * `onEpisodeNeeded` (creates a skeleton row on the spot).
   *
   * Returns `null` when no resolution is possible — the caller falls back to
   * the `ep#N` placeholder key.
   */
  function resolveEpId(episode: number, create: boolean): string | null {
    const cached = epIdCache.get(episode);
    if (cached) return cached;

    const resolved = ctx.onResolveEpisode?.(episode) ?? null;
    if (resolved) {
      epIdCache.set(episode, resolved);
      return resolved;
    }

    if (create) {
      try {
        const created = ctx.onEpisodeNeeded?.(episode) ?? null;
        if (created) {
          epIdCache.set(episode, created);
          return created;
        }
      } catch (err) {
        console.error("[agent-doc-stream] agentDocStreamBridge onEpisodeNeeded failed:", err);
      }
    }

    return null;
  }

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
     * Start the destination stream as soon as a validated document skill begins,
     * before the provider emits a tag or a complete tool-call payload.
     */
    startSkill(skillName: string): void {
      try {
        const key = streamKeyForSkill(skillName, ctx, epIdCache, resolveEpId);
        if (!key || published.has(key)) return;
        registry.begin(ctx.projectId, key);
        published.set(key, 0);
      } catch (err) {
        console.error("[agent-doc-stream] agent doc stream bridge skill start failed:", err);
      }
    },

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
            const key = streamKeyForBlock(tag, block.attrs, ctx, epIdCache, resolveEpId);
            if (key) latest.set(key, cleanLiveBlockContent(block.content, tag));
          }
        }
        for (const [key, content] of latest) publish(key, content);
      } catch (err) {
        console.error("[agent-doc-stream] agent doc stream bridge feed failed:", err);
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
        const write = streamWriteForToolCall(call, ctx, epIdCache, resolveEpId);
        if (!write) return;
        publish(write.key, write.content);
        toolCalls.set(call.id, write.key);
      } catch (err) {
        console.error("[agent-doc-stream] agent doc stream bridge tool_call failed:", err);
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
        console.error("[agent-doc-stream] agent doc stream bridge tool_result failed:", err);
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

export function streamKeyForSkill(
  skillName: string,
  ctx: AgentDocStreamContext,
  epIdCache?: Map<number, string>,
  resolveEpId?: (episode: number, create: boolean) => string | null,
): string | null {
  switch (skillName) {
    case "story-skeleton":
      return generationStreamKey.skeleton(ctx.projectId);
    case "adaptation-strategy":
      return generationStreamKey.strategy(ctx.projectId);
    case "script-content":
      return generationStreamKey.episodeScript(
        episodeRefKey({}, ctx, epIdCache, resolveEpId, false),
      );
    case "director-plan":
      return generationStreamKey.shootingPlan(
        episodeRefKey({}, ctx, epIdCache, resolveEpId, false),
      );
    default:
      return null;
  }
}

export function streamWriteForToolCall(
  call: ToolCall,
  ctx: AgentDocStreamContext,
  epIdCache?: Map<number, string>,
  resolveEpId?: (episode: number, create: boolean) => string | null,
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
        ? episodeRef(data.episode, epIdCache, resolveEpId)
        : "surface");
    return { key: generationStreamKey.episodeScript(ref), content };
  }

  if (kind === "episode_production_workspace") {
    const workspaceKind = stringField(data.kind);
    const content = stringField(data.content);
    if (workspaceKind !== "shooting_plan" || !content) return null;
    const explicit = stringField(data.scriptEpisodeId) || ctx.surfaceScriptEpisodeId;
    if (explicit) return { key: generationStreamKey.shootingPlan(explicit), content };
    // Try to resolve by episode number
    const epNum =
      typeof data.episode === "number" && Number.isFinite(data.episode) ? data.episode : null;
    const ref = epNum != null ? episodeRef(epNum, epIdCache, resolveEpId) : "surface";
    return { key: generationStreamKey.shootingPlan(ref), content };
  }

  return null;
}

/** Map a captured tag + its opening attributes to a registry stream key. */
export function streamKeyForBlock(
  tag: CapturedTag,
  attrs: Record<string, string>,
  ctx: AgentDocStreamContext,
  epIdCache?: Map<number, string>,
  resolveEpId?: (episode: number, create: boolean) => string | null,
): string | null {
  switch (tag) {
    case "storySkeleton":
      return generationStreamKey.skeleton(ctx.projectId);
    case "adaptationStrategy":
      return generationStreamKey.strategy(ctx.projectId);
    case "scriptItem":
      return generationStreamKey.episodeScript(
        episodeRefKey(attrs, ctx, epIdCache, resolveEpId, true),
      );
    case "scriptPlan":
      return generationStreamKey.shootingPlan(
        episodeRefKey(attrs, ctx, epIdCache, resolveEpId, false),
      );
    default:
      return null;
  }
}

/**
 * A stable per-episode key fragment: the explicit episode id when known,
 * otherwise resolved from the epIdCache / callbacks, or the `ep#N` placeholder.
 *
 * @param create - when true (scriptItem open tag), call `onEpisodeNeeded` to
 *   create a skeleton DB row immediately so the real id is available for all
 *   subsequent tag types (scriptPlan, write_storyboard_rows) in this turn.
 */
function episodeRefKey(
  attrs: Record<string, string>,
  ctx: AgentDocStreamContext,
  epIdCache?: Map<number, string>,
  resolveEpId?: (episode: number, create: boolean) => string | null,
  create = false,
): string {
  const ref = inferEpisodeCaptureRef(attrs, ctx.userText, ctx.surfaceScriptEpisodeId);
  if (ref.scriptEpisodeId) return ref.scriptEpisodeId;
  if (ref.episode) {
    const realId = resolveEpId?.(ref.episode, create) ?? epIdCache?.get(ref.episode) ?? null;
    if (realId) return realId;
    return `ep#${ref.episode}`;
  }
  return "surface";
}

/**
 * Resolve an episode number to a real DB id string (e.g. `"sep_abc123"`),
 * or fall back to the `ep#N` placeholder.
 */
function episodeRef(
  episode: number,
  epIdCache?: Map<number, string>,
  resolveEpId?: (episode: number, create: boolean) => string | null,
): string {
  const realId = resolveEpId?.(episode, false) ?? epIdCache?.get(episode) ?? null;
  return realId ?? `ep#${episode}`;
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

/**
 * Remove a duplicated same-type opening wrapper from a live block. Models can
 * emit `<tag><tag attrs>body</tag></tag>`; the completed capture parser already
 * normalizes that shape, so the live mirror must expose the same visible
 * content. When the nested opening tag is still split across provider deltas,
 * hold it back until `>` arrives instead of leaking protocol text into the UI.
 */
function cleanLiveBlockContent(content: string, tag: string): string {
  let cleaned = content.trimStart();
  const prefix = `<${tag}`;

  while (cleaned.startsWith(prefix)) {
    const boundary = cleaned[prefix.length];
    if (boundary !== undefined && boundary !== ">" && !/\s/.test(boundary)) break;

    const openingEnd = cleaned.indexOf(">");
    if (openingEnd === -1) return "";
    cleaned = cleaned.slice(openingEnd + 1).trimStart();
  }

  return cleaned;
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
