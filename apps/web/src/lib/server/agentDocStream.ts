/**
 * 把 agent 正在输出的标签块实时镜像进生成流注册表，让骨架、改编策略、剧集剧本、分镜计划等目标面板
 * 在整轮结束前就能逐段显示文档，而不是等轮末的 `captureStructured` 捕获。
 *
 * 数据通道：session 事件里的 assistant 增量文本 / `write_project_state` 工具调用 → 本桥 → 生成流注册表
 * → 项目 SSE → 页面面板。token 增量本来就会流进聊天区，这里是把同一份内容再送到文档自己的界面。
 * 与 {@link extractTaggedBlocks} 的区别：那个只匹配已经闭合的 `<tag>…</tag>`，这里在开标签一出现就认出，
 * 并把不断增长的内文一直推下去，直到闭标签或轮次结束。
 * 边界：尽力而为的实时反馈；数据库内容仍以轮末的权威捕获为准。
 */

import type { ToolCall } from "@markartland/agent";
import { CAPTURED_TAGS, type CapturedTag } from "@markartland/shared";
import { inferEpisodeCaptureRef } from "./agentCapture";
import {
  type GenerationStreamRegistry,
  generationStream,
  generationStreamKey,
} from "./generationStream";

/** 桥接上下文：项目、本轮用户原话，以及两个由调用方提供的剧集解析回调。 */
export interface AgentDocStreamContext {
  projectId: string;
  /** 本轮用户原话，用于推断目标剧集。 */
  userText?: string;
  /** 制作页当前选中的剧集 id。 */
  surfaceScriptEpisodeId?: string;
  /**
   * 流式过程中第一次遇到某个未出现过的剧集号的 `<scriptItem>` 开标签时调用。
   * 桥会同步调用它（SQLite 写入是同步的），好立刻拿到真实行 id 当流 key，而不是用推断出来的 `ep#N` 占位符。
   *
   * 返回 null 或抛异常都安全：桥会退回 `ep#N`。
   */
  onEpisodeNeeded?: (episode: number) => string | null;
  /**
   * 按剧集号查已有行、不新建。用于把旧轮次建过的 `ep#N` 翻译成真实 id。
   * 返回 null 时退回 `ep#N` 占位 key。
   */
  onResolveEpisode?: (episode: number) => string | null;
}

/** 一次正则扫描到的标签块；`closed` 为 false 表示闭标签还没出现（仍在流式增长）。 */
interface LiveBlock {
  attrs: Record<string, string>;
  content: string;
  closed: boolean;
}

/**
 * 创建一轮对话的文档流桥。`registry` 只为测试注入，运行期用进程级单例。
 *
 * 所有对外方法都吞掉自身异常（内部 console.error 记录），因为它们在 session 的 emit 循环里同步执行，
 * 镜像失败不能破坏聊天流。
 */
export function createAgentDocStreamBridge(
  ctx: AgentDocStreamContext,
  registry: GenerationStreamRegistry = generationStream,
) {
  // key → 已推送的内文长度，保证每次只追加新到的字符。
  const published = new Map<string, number>();
  // toolCallId → 该调用打开的流 key，用于在 tool_result 时判定成功或失败。
  const toolCalls = new Map<string, string>();

  /**
   * ep#N → 真实剧集行 id。桥遇到某集号的 <scriptItem> 标签后立刻填上，
   * 后续的 scriptPlan / write_storyboard_rows 就能用真实 id 当流 key，制作页面板按真实 id 订阅即可。
   */
  const epIdCache = new Map<number, string>();

  /**
   * 把 `ep#N` 解析成真实行 id：先查缓存，再问 `onResolveEpisode`（查已有行），最后才 `onEpisodeNeeded`（现场建骨架行）。
   *
   * 都解析不出来时返回 null，调用方退回 `ep#N` 占位 key。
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

  /** 首次推送某 key 时先 `begin` 建流；之后只追加比已推送长度多出来的部分，长度不变就什么都不做。 */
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
     * 一个已验证的文档技能开始时就把目标流开出来，不等 provider 吐出标签或完整的工具调用参数，
     * 这样面板会先进入生成态而不是空白。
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
     * 送入本轮目前的累计 assistant 文本。它跑在 session 未被隔离的 emit 循环里，所以绝不能抛异常——
     * 镜像文档失败不能带坏聊天轮次。
     */
    feed(fullAssistantText: string): void {
      // 没有 "<" 就不可能有标签：纯散文的长轮次因此不必每个增量都重扫一遍（否则是 O(n²)）。
      if (!fullAssistantText.includes("<")) return;
      try {
        // 同一 key 以最后一块为准：重复输出或修订过的块覆盖前面的。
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
     * 技能常常先通过 `write_project_state` 落库，最后才补一段 XML 确认。这里把那次结构化写入
     * 立刻镜像出去，免得模型漏掉或拖延标签时面板一直空着。
     */
    feedToolCall(call: ToolCall): void {
      if (call.name !== "write_project_state") return;
      try {
        const write = streamWriteForToolCall(call, ctx, epIdCache, resolveEpId);
        if (!write) return;
        publish(write.key, write.content);
        // 记下调用与 key 的对应，tool_result 回来时才知道结束哪个流。
        toolCalls.set(call.id, write.key);
      } catch (err) {
        console.error("[agent-doc-stream] agent doc stream bridge tool_call failed:", err);
      }
    },

    /** 工具返回后结束对应文档流：结果里带错误就 fail，否则 finish。未登记过的 callId 直接忽略。 */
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

    /** 结束本轮开过的所有文档流（轮末权威捕获已经把它们写库了）。重复结束由 registry 自己忽略。 */
    finishAll(): void {
      for (const key of published.keys()) {
        try {
          registry.finish(ctx.projectId, key);
        } catch {
          /* best-effort */
        }
      }
    },

    /** 把本轮开过的所有文档流标为失败（轮次中止或报错），并清掉工具调用登记。 */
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

/**
 * 文档技能名 → 生成流 key；不产出文档的技能返回 null。
 *
 * 技能开始时还没有标签属性可用，剧集只能靠上下文推断，因此不允许新建骨架行（`create: false`），
 * 免得技能还没写内容就先落一行空 EP。
 */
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

/**
 * 把 `write_project_state` 的参数映射成「流 key + 文档正文」，映射不到返回 null。
 *
 * 只认三类写入：`script_workspace`（骨架 / 改编策略）、`script_episode`（剧集剧本）、
 * `episode_production_workspace` 的 `shooting_plan`（分镜计划）。剧集引用按显式 id → 上下文选中集 → 集数解析
 * 的顺序取，都取不到用 `surface` 占位。
 */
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
    // 没有显式 id 时按集数解析；连集数都没有就挂到 surface 占位 key 上。
    const epNum =
      typeof data.episode === "number" && Number.isFinite(data.episode) ? data.episode : null;
    const ref = epNum != null ? episodeRef(epNum, epIdCache, resolveEpId) : "surface";
    return { key: generationStreamKey.shootingPlan(ref), content };
  }

  return null;
}

/** 捕获标签 + 开标签属性 → 生成流 key；不产出文档的标签返回 null。 */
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
 * 剧集维度的稳定 key 片段：优先显式剧集 id，其次从 epIdCache / 回调解析，最后才是 `ep#N` 占位符。
 *
 * @param create - 为 true 时（`scriptItem` 开标签）会调 `onEpisodeNeeded` 现场建一行骨架，
 *   这样本轮后续的 scriptPlan、write_storyboard_rows 都能拿到真实 id。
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
 * 把剧集号解析成真实行 id 字符串（如 `sep_abc123`）；解析不到退回 `ep#N` 占位符。
 * 这里只查不建（`create: false`）。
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
 * 找出 `text` 里每一处 `<tag …>`，连同它到配对 `</tag>` 之间的内文（仍在流式时截到文本末尾），
 * 以及是否已经闭合。
 *
 * 未闭合的块匹配后直接跳到文本末尾：避免把同一段未闭合内文里的嵌套开标签重复算成新块。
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
 * 去掉内文开头重复的同名包裹标签。模型可能吐出 `<tag><tag attrs>body</tag></tag>`，
 * 轮末的捕获解析器已经会归一化这种形状，实时镜像必须显示同样的内容。
 * 嵌套开标签还被 provider 增量切开时，先按住不放（返回空串），等 `>` 到了再显示，避免把协议文本漏给界面。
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

/** 解析开标签属性，双引号、单引号、无引号三种写法都接受；同名属性以最后出现的为准。 */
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

/** 取对象字段；数组、null 与其它类型都按「没有」处理，返回 null。 */
function objectField(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 取字符串字段并 trim；其它类型按空串处理（工具参数来自模型，形状不可信）。 */
function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 从工具结果里取失败原因：优先显式 `error` 文本，其次 `ok === false`，都没有则视为成功。 */
function toolResultError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const maybe = result as { error?: unknown; ok?: unknown };
  if (typeof maybe.error === "string" && maybe.error.trim()) return maybe.error;
  if (maybe.ok === false) return "write_project_state_failed";
  return null;
}
