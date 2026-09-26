/**
 * Agent 历史压缩：把旧对话压成一段摘要，保留最近几条消息，原文另存成可回查的分块文件。
 *
 * 数据通道：`AgentSession` 的消息历史 → 本模块的提示词与重建函数 → provider 调用 → 新的历史数组。
 * 这里不用「复制一份历史再单独发一次请求」的做法，而是把压缩指令插进当前对话、走正常调用路径，
 * 于是这次压缩调用本身就能复用已有的前缀缓存（system + tools + 历史）。模型返回
 * `<topics>` 与 `<summary>`，随后历史重建为 system + 摘要（`user` 角色、`systemInjected`）+ 最近消息，
 * 原文归档到分块文件，摘要里带上分块路径供回查（当前仓库没有读取分块文件的工具，只有
 * `apps/web/src/lib/server/agentArchive.ts` 把分块列给界面，见 findings）。
 *
 * 不变量：重建与截取尾部时都不得拆散 `toolCalls` 与其对应的 tool 结果消息（见 `recentTail`）。
 */

import { type AgentMessage, agentMessageText } from "./types.js";

/**
 * 压缩调用的提示词，作为一条 `user` 消息插入当前对话。
 *
 * 响应 schema：必须同时给出 `<topics>…</topics>` 与 `<summary>…</summary>`，纯文本、不许调用工具；
 * 解析见 `parseTopics` / `parseSummary`，两者都容忍标签未闭合。
 */
export const COMPRESSION_PROMPT = `${"═".repeat(60)}
CRITICAL: TASK CHANGE - MEMORY COMPRESSION MODE
${"═".repeat(60)}
The conversation above has ENDED. You are now in MEMORY COMPRESSION MODE.

1. This is NOT a continuation of the conversation.
2. DO NOT respond to any requests in the conversation above.
3. DO NOT call ANY tools. Your response MUST be PURE TEXT ONLY.

YOUR ONLY TASK: summarize the conversation above.

REQUIRED FORMAT:
You MUST wrap your topics and summary in XML tags:
<topics>topic 1, topic 2, topic 3</topics>
<summary>
Your full summary here.
</summary>

Focus on: the user's creative goals and decisions, workspace/state changes,
assets and storyboards touched, errors and fixes, current work status and
pending steps.

Begin NOW. PURE TEXT only, starting with <topics>...</topics> then <summary>...</summary>.`;

/** 一次归档分块：摘要里带上它的路径与主题，供之后回查原文。 */
export interface ChunkRef {
  /** 归档文件位置，data-root 相对引用（`toDataRef` 转换后的 portable 形态）。 */
  path: string;
  /** 压缩时抽出的主题串，用于回查时判断该分块讲什么；抽不到时为空串。 */
  topics: string;
  /** 归档时间，单位 ms（`Date.now()`）。 */
  createdAt: number;
}

/** 构造压缩指令消息：`user` 角色 + `systemInjected`，所以对 UI 不可见，也不会被当成用户发言。 */
export function buildCompressionMessage(): AgentMessage {
  return { role: "user", content: COMPRESSION_PROMPT, systemInjected: true };
}

/** 从响应里取 `<topics>`；三级兜底按顺序尝试，全都取不到返回 null（触发不了主题标注，不算失败）。 */
export function parseTopics(content: string): string | null {
  // 1. 先按标准的 <topics>...</topics> 配对标签取。
  const m = content.match(/<topics>([\s\S]*?)<\/topics>/i);
  if (m?.[1]?.trim()) return m[1].trim();

  // 2. 兜底：标签没闭合时取到 <summary> 或文末。
  const mUnclosed = content.match(/<topics>([\s\S]*?)(?:<summary>|$)/i);
  if (mUnclosed?.[1]?.trim()) {
    return mUnclosed[1].replace(/<\/topics>/gi, "").trim();
  }

  // 3. 兜底：匹配以 "Topics:" 之类开头的行。
  const mLine = content.match(/^(?:Topics|主题|話題)\s*:\s*(.+)$/im);
  if (mLine?.[1]?.trim()) return mLine[1].trim();

  return null;
}

/** 从响应里取 `<summary>`；标签没闭合就取到文末，再兜底为去掉 topics 段落后的全文。取不到返回 null。 */
export function parseSummary(content: string): string | null {
  const m = content.match(/<summary>([\s\S]*?)<\/summary>/i);
  if (m?.[1]) return m[1].trim();

  // 容忍未闭合的 <summary> 标签。
  const mUnclosed = content.match(/<summary>([\s\S]*?)$/i);
  if (mUnclosed?.[1]) return mUnclosed[1].trim();

  const stripped = content
    .replace(/<topics>[\s\S]*?<\/topics>\n*/gi, "")
    .replace(/<topics>[\s\S]*?$/gi, "")
    .trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * 压缩后重建消息列表：system + 摘要 + 最近消息。
 *
 * 摘要用 `user` 角色（有些严格的 provider 会拒绝没有 user 轮的对话历史），同时打 `systemInjected`
 * 让 UI 不显示它，打 `compressedSummary` 让回放逻辑知道这里要展开分块引用。
 * 原文里的 system 消息只保留第一条（系统提示词），其余 `system` 角色消息在这里丢掉。
 */
export function rebuildWithCompression(input: {
  original: AgentMessage[];
  summaryText: string;
  recent: AgentMessage[];
  chunkPath?: string;
  topics?: string | null;
  previousChunks?: ChunkRef[];
}): AgentMessage[] {
  const { original, summaryText, recent, chunkPath, topics, previousChunks = [] } = input;
  const system = original.find((m) => m.role === "system");

  let framed = `[Compressed conversation summary — previous turns archived]\n\n${summaryText}`;

  if (previousChunks.length > 0) {
    // 只列最近 10 个分块（新的在前）：全部列出会把摘要本身撑大，反而吃掉压缩换来的空间；
    // 更早的分块仍有归档文件，需要时按名字取。
    const visible = previousChunks.slice(-10).reverse();
    const older = previousChunks.length - visible.length;
    framed += "\n\n---\nPrevious chunks (newest first):\n";
    framed += visible.map((c) => `- ${c.path}${c.topics ? ` — ${c.topics}` : ""}`).join("\n");
    if (older > 0) framed += `\n- … and ${older} older chunks`;
    framed += "\nRecall details from these chunks via project state when needed.";
  }
  if (chunkPath) {
    framed += `\n\n---\nCurrent chunk archived at: ${chunkPath}`;
  }

  const summaryMsg: AgentMessage = {
    role: "user",
    content: framed,
    compressedSummary: true,
    systemInjected: true,
    chunkPath,
    topics: topics ?? undefined,
  };

  // system 提示词由上面单独拼回第一条，这里再出现会重复。
  const safeRecent = recent.filter((m) => m.role !== "system");
  return [system, summaryMsg, ...safeRecent].filter((m): m is AgentMessage => m !== undefined);
}

/**
 * 挑出保留原文的最近尾部，绝不切开 `assistant(toolCalls)` 与 tool 结果这一对。
 *
 * provider 要求每条带 `toolCalls` 的 assistant 消息后面必须跟齐对应的 tool 结果消息；
 * 拆开会在 API 层被拒，压缩后的下一次调用直接失败，会话就废了。所以这里会越过落在窗口外的
 * 孤立 tool 结果，也越过拥有它们的 assistant(toolCalls) 消息，保证配对完整。
 */
export function recentTail(messages: AgentMessage[], keep: number): AgentMessage[] {
  const nonSystem = messages.filter((m) => m.role !== "system");
  let start = Math.max(0, nonSystem.length - keep);
  // 不要从「调用在窗口外」的 tool 结果开始。
  while (start < nonSystem.length && nonSystem[start]?.role === "tool") start++;
  // 跳过孤立 tool 结果后，检查边界前一条是不是这些结果的 assistant(toolCalls)；
  // 是就往回包上它，否则历史里会出现「有 toolCalls 但没有对应 tool 结果」的 assistant 消息，
  // 主流 provider 一律拒绝。
  if (start > 0) {
    const parent = nonSystem[start - 1];
    if (parent?.role === "assistant" && parent.toolCalls?.length) {
      start = start - 1;
    }
  }
  // 若窗口第一条是带 toolCalls 的 assistant，它的 tool 结果可能被切在窗口外。
  // 只有全部结果都在窗口内时才往回包；否则整块丢掉，保持历史合法。
  const first = start < nonSystem.length ? nonSystem[start] : undefined;
  if (first?.toolCalls?.length) {
    const callIds = new Set(first.toolCalls.map((c) => c.id));
    let resultsInside = true;
    for (let i = start + 1; i < nonSystem.length; i++) {
      const msg = nonSystem[i];
      if (!msg) break;
      if (msg.role !== "tool") break;
      if (msg.toolCallId && !callIds.has(msg.toolCallId)) {
        resultsInside = false;
        break;
      }
    }
    if (!resultsInside) {
      // 把这条 assistant 消息连同它的 tool 结果一起丢出窗口。
      while (
        start < nonSystem.length &&
        (nonSystem[start]?.role === "assistant" || nonSystem[start]?.role === "tool")
      )
        start++;
    }
  }
  return nonSystem.slice(start);
}

/**
 * 估算历史占用的 token 数，供压缩阈值比较用；结果向上取整。
 *
 * 这是估算不是真值：provider 的实际分词由各家决定，这里只求量级正确、跨 provider 稳定。
 */
export function estimateTokens(messages: AgentMessage[]): number {
  let tokens = 0;
  for (const m of messages) {
    tokens += countStringTokens(agentMessageText(m.content));
    if (m.toolCalls) {
      tokens += countStringTokens(JSON.stringify(m.toolCalls));
    }
  }
  return Math.ceil(tokens);
}

/**
 * 按字符数估 token：ASCII 每个约 0.25 token，非 ASCII（CJK、emoji…）每个约 1.25 token。
 *
 * 系数是经验值（估算用，不参与计费）；CJK 必须单独算——按 ASCII 的系数估，中文历史的
 * token 量会只有实际值的约 1/5。
 */
function countStringTokens(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 127) {
      count += 0.25;
    } else {
      // 非 ASCII 字符（含 CJK、emoji 等）每个大致 1 到 1.5 token。
      count += 1.25;
    }
  }
  return count;
}
