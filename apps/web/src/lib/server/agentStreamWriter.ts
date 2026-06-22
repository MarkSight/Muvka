import { defaultTextModelName } from "@/lib/server/llm";
import type { SessionEvent } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import { estimateTextCost } from "@markartland/providers";
import { collectProjectChanges } from "@markartland/shared";
import { type DataStreamWriter, formatDataStreamPart } from "ai";
import type { AgentTranscriptUsage } from "./agentTranscript";

/**
 * Translates the agent session's event stream into AI-SDK data-stream parts.
 *
 * Both the live POST turn and the GET re-attach (resume) endpoint render the
 * same event families the same way — extracting this keeps the two stream
 * surfaces byte-for-byte consistent, so a client that reconnects mid-turn sees
 * exactly what it would have seen had it never disconnected.
 */

/** Tools whose results change structured page state → the panel re-syncs. */
export const SYNC_TOOLS = new Set([
  "write_project_state",
  "write_storyboard_rows",
  "create_generation_task",
  "invoke_skill",
]);

export interface AgentStreamWriterState {
  /** toolCallId → toolName, so tool_result can decide whether to emit a sync. */
  callNames: Map<string, string>;
  /**
   * assistant_delta and assistant_text are mutually exclusive: delta is the
   * streaming form, text the non-streaming fallback. Once a delta is seen the
   * final text event is suppressed to avoid doubling the output.
   */
  sawAssistantDelta: boolean;
  totals: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
}

export function createAgentStreamWriterState(): AgentStreamWriterState {
  return {
    callNames: new Map(),
    sawAssistantDelta: false,
    totals: { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

/**
 * Write one session event to the data stream. The writer may already be closed
 * (stop / disconnect) while the agent loop keeps emitting — every write is
 * guarded so a dead stream never breaks the turn or the replay.
 */
export function writeAgentStreamEvent(
  writer: DataStreamWriter,
  event: SessionEvent,
  state: AgentStreamWriterState,
  meta: { projectId: string; sessionId: string },
): void {
  const safeWrite = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* stream closed */
    }
  };

  switch (event.type) {
    case "skill_started":
      break;
    case "turn_started":
      safeWrite(() =>
        writer.writeData({
          type: "sync",
          changes: [
            { domain: "agent_history", projectId: meta.projectId, objectId: meta.sessionId },
          ],
        } as any),
      );
      break;
    case "assistant_delta":
      state.sawAssistantDelta = true;
      safeWrite(() => writer.write(formatDataStreamPart("text", event.text)));
      break;
    case "assistant_text":
      if (!state.sawAssistantDelta) {
        safeWrite(() => writer.write(formatDataStreamPart("text", event.text)));
      }
      break;
    case "reasoning_delta":
      safeWrite(() => writer.write(formatDataStreamPart("reasoning", event.text)));
      break;
    case "tool_call":
      state.callNames.set(event.call.id, event.call.name);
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
            result: truncateAgentResult(event.result),
          }),
        ),
      );
      // Any state-writing tool finished → tell the page to re-pull content.
      const name = state.callNames.get(event.callId);
      if (name && SYNC_TOOLS.has(name)) {
        const changes = collectProjectChanges(event.result);
        safeWrite(() => writer.writeData({ type: "sync", tool: name, changes } as any));
      }
      break;
    }
    case "usage":
      state.totals.promptTokens += event.usage.promptTokens || 0;
      state.totals.completionTokens += event.usage.completionTokens || 0;
      state.totals.cacheReadTokens += event.usage.cacheReadTokens ?? 0;
      state.totals.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0;
      break;
    case "state_changed":
      safeWrite(() => writer.writeData({ type: "sync", changes: event.changes } as any));
      break;
    case "user_question":
      safeWrite(() => writer.writeData({ type: "user_question", question: event.question } as any));
      break;
    default:
      break;
  }
}

/** Emit the per-turn usage annotation and the terminal finish_message part. */
export function writeAgentTurnFinish(
  writer: DataStreamWriter,
  state: AgentStreamWriterState,
  db: MarkArtLandDb,
  projectId: string,
  modelOverride?: string,
): void {
  const safeWrite = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* stream closed */
    }
  };
  safeWrite(() =>
    writer.writeMessageAnnotation(
      agentUsageAnnotation(state, db, projectId, modelOverride) as unknown as Record<
        string,
        string | number | boolean | null
      >,
    ),
  );
  safeWrite(() =>
    writer.write(
      formatDataStreamPart("finish_message", {
        finishReason: "stop",
        usage: {
          promptTokens: state.totals.promptTokens,
          completionTokens: state.totals.completionTokens,
        },
      }),
    ),
  );
}

export function agentUsageAnnotation(
  state: AgentStreamWriterState,
  db: MarkArtLandDb,
  projectId: string,
  modelOverride?: string,
): AgentTranscriptUsage {
  const model = modelOverride || defaultTextModelName(db, projectId) || "";
  const { costUsd } = estimateTextCost(model, state.totals);
  return {
    type: "usage",
    ...state.totals,
    totalTokens:
      state.totals.promptTokens + state.totals.completionTokens + state.totals.cacheWriteTokens,
    cacheHit: state.totals.cacheReadTokens > 0,
    costUsd,
  };
}

export function truncateAgentResult(result: unknown): unknown {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text && text.length > 2000) return `${text.slice(0, 2000)}… (truncated)`;
  return result;
}
