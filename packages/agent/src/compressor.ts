import type { AgentMessage } from "./types.js";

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
First a <topics> line listing 3-6 key topic phrases (comma-separated).
Then the full summary wrapped in <summary> tags.

Focus on: the user's creative goals and decisions, workspace/state changes,
assets and storyboards touched, errors and fixes, current work status and
pending steps.

Begin NOW. PURE TEXT only, starting with <topics> then <summary>.`;

export interface ChunkRef {
  path: string;
  topics: string;
  createdAt: number;
}

export function buildCompressionMessage(): AgentMessage {
  return { role: "user", content: COMPRESSION_PROMPT, systemInjected: true };
}

export function parseTopics(content: string): string | null {
  const m = content.match(/<topics>([\s\S]*?)<\/topics>/);
  return m?.[1]?.trim() ?? null;
}

export function parseSummary(content: string): string | null {
  const m = content.match(/<summary>([\s\S]*?)<\/summary>/);
  // Fall back to the whole text (minus topics) if the model skipped the tags.
  if (m?.[1]) return m[1].trim();
  const stripped = content.replace(/<topics>[\s\S]*?<\/topics>\n*/g, "").trim();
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

/** Rough token estimate (chars/4) used for compression thresholds. */
export function estimateTokens(messages: AgentMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length;
    if (m.toolCalls) chars += JSON.stringify(m.toolCalls).length;
  }
  return Math.ceil(chars / 4);
}
