import { type AgentMessage, agentMessageText } from "./types.js";

/**
 * Insert-then-Compress.
 *
 * Compression is not a separate API call with a copied history. Instead a
 * small compression instruction is INSERTED into the live conversation and
 * sent through the normal call path — so the compression call itself reuses
 * the existing prefix cache (system + tools + history). The model returns
 * <topics> + <summary>; the history is then rebuilt as
 *   system + summary(user, system-injected) + recent messages
 * and the full original history is archived to a chunk file the agent can
 * recall later with a state-read tool.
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

export interface ChunkRef {
  path: string;
  topics: string;
  createdAt: number;
}

export function buildCompressionMessage(): AgentMessage {
  return { role: "user", content: COMPRESSION_PROMPT, systemInjected: true };
}

export function parseTopics(content: string): string | null {
  // 1. Try to match standard <topics>...</topics> tag first
  const m = content.match(/<topics>([\s\S]*?)<\/topics>/i);
  if (m?.[1]?.trim()) return m[1].trim();

  // 2. Fallback to matching unclosed <topics> tag up to next tag or end of line/string
  const mUnclosed = content.match(/<topics>([\s\S]*?)(?:<summary>|$)/i);
  if (mUnclosed?.[1]?.trim()) {
    return mUnclosed[1].replace(/<\/topics>/gi, "").trim();
  }

  // 3. Fallback to lines starting with "Topics:" or similar
  const mLine = content.match(/^(?:Topics|主题|話題)\s*:\s*(.+)$/im);
  if (mLine?.[1]?.trim()) return mLine[1].trim();

  return null;
}

export function parseSummary(content: string): string | null {
  const m = content.match(/<summary>([\s\S]*?)<\/summary>/i);
  if (m?.[1]) return m[1].trim();

  // Support unclosed <summary> tag
  const mUnclosed = content.match(/<summary>([\s\S]*?)$/i);
  if (mUnclosed?.[1]) return mUnclosed[1].trim();

  const stripped = content
    .replace(/<topics>[\s\S]*?<\/topics>\n*/gi, "")
    .replace(/<topics>[\s\S]*?$/gi, "")
    .trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * Rebuild the message list after compression:
 * system + summary + recent. The summary is a `user` message (some strict
 * providers reject histories without a user turn) flagged systemInjected so
 * the UI hides it, and compressedSummary so replay knows to expand chunks.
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

  const safeRecent = recent.filter((m) => m.role !== "system");
  return [system, summaryMsg, ...safeRecent].filter((m): m is AgentMessage => m !== undefined);
}

/**
 * Pick the recent tail to keep uncompressed, never splitting an
 * assistant-toolCalls / tool-result pair.
 */
export function recentTail(messages: AgentMessage[], keep: number): AgentMessage[] {
  const nonSystem = messages.filter((m) => m.role !== "system");
  let start = Math.max(0, nonSystem.length - keep);
  // Don't start on a tool result whose call is outside the window.
  while (start < nonSystem.length && nonSystem[start]?.role === "tool") start++;
  return nonSystem.slice(start);
}

/** Rough token estimate used for compression thresholds. Supports CJK characters. */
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

function countStringTokens(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 127) {
      count += 0.25;
    } else {
      // Non-ASCII characters (including CJK, emoji, etc.) tend to be around 1 to 1.5 tokens each.
      count += 1.25;
    }
  }
  return count;
}
