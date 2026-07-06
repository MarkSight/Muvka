import { toAgentApprovalDataPart } from "@/lib/agentUiMessage";
import { defaultTextModelName } from "@/lib/server/llm";
import type { SessionEvent } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import { estimateTextCost } from "@markartland/providers";
import { collectProjectChanges } from "@markartland/shared";
import type { UIMessageStreamWriter } from "ai";
import type { AgentTranscriptUsage } from "./agentTranscript";

/**
 * Translates the agent session's event stream into AI-SDK UI-message-stream
 * chunks.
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
  /**
   * Open streaming block ids. The UI message stream merges chunks by block id,
   * so each contiguous run of text (or reasoning) becomes exactly one UI part;
   * a tool call (or a family switch) closes the run and the next delta opens a
   * new part — preserving the v4 part-grouping order in the transcript.
   */
  openTextId: string | null;
  openReasoningId: string | null;
  blockSeq: number;
  totals: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  /** A1: aggregate lifecycle timings across all model calls in this turn. */
  performance: {
    stepDurationMs: number;
    toolDurationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

export function createAgentStreamWriterState(): AgentStreamWriterState {
  return {
    callNames: new Map(),
    sawAssistantDelta: false,
    openTextId: null,
    openReasoningId: null,
    blockSeq: 0,
    totals: { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    performance: { stepDurationMs: 0, toolDurationMs: 0, timeToFirstOutputMs: null },
  };
}

/**
 * Write one session event to the UI message stream. The writer may already be
 * closed (stop / disconnect) while the agent loop keeps emitting — every write
 * is guarded so a dead stream never breaks the turn or the replay.
 */
export function writeAgentStreamEvent(
  writer: UIMessageStreamWriter,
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
        writer.write({
          type: "data-sync",
          transient: true,
          data: {
            changes: [
              { domain: "agent_history", projectId: meta.projectId, objectId: meta.sessionId },
            ],
          },
        }),
      );
      break;
    case "assistant_delta":
      state.sawAssistantDelta = true;
      safeWrite(() => writeTextDelta(writer, state, event.text));
      break;
    case "assistant_text":
      if (!state.sawAssistantDelta) {
        safeWrite(() => writeTextDelta(writer, state, event.text));
      }
      break;
    case "reasoning_delta":
      safeWrite(() => writeReasoningDelta(writer, state, event.text));
      break;
    case "tool_call":
      state.callNames.set(event.call.id, event.call.name);
      safeWrite(() => {
        closeOpenStreamBlocks(writer, state);
        writer.write({
          type: "tool-input-available",
          toolCallId: event.call.id,
          toolName: event.call.name,
          input: event.call.arguments,
          dynamic: true,
        });
      });
      break;
    case "tool_result": {
      const errorCode = extractToolErrorCode(event.result);
      const isError = isToolResultErrorValue(event.result);
      safeWrite(() =>
        writer.write({
          type: "tool-output-available",
          toolCallId: event.callId,
          output: truncateAgentResult(event.result),
          dynamic: true,
          ...(isError ? { isError: true } : {}),
        }),
      );
      // B2: when the tool returned a stable error code (invalid_tool_context,
      // unknown_tool, etc.), emit it as a separate data part so the UI can
      // color-code the failure without parsing the (possibly truncated) output.
      if (errorCode) {
        safeWrite(() =>
          writer.write({
            type: "data-tool_error",
            transient: true,
            data: { toolCallId: event.callId, code: errorCode },
          }),
        );
      }
      // A2: per-tool duration so StepsBlock can render timing without a clock.
      if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
        safeWrite(() =>
          writer.write({
            type: "data-tool_timing",
            transient: true,
            data: { toolCallId: event.callId, durationMs: Math.max(0, event.durationMs as number) },
          }),
        );
      }
      // Any state-writing tool finished → tell the page to re-pull content.
      const name = state.callNames.get(event.callId);
      if (name && SYNC_TOOLS.has(name)) {
        const changes = collectProjectChanges(event.result);
        safeWrite(() =>
          writer.write({ type: "data-sync", transient: true, data: { tool: name, changes } }),
        );
      }
      break;
    }
    case "approval":
      safeWrite(() =>
        writer.write({
          ...toAgentApprovalDataPart({ type: "approval", ...event.approval }),
          transient: false,
        }),
      );
      break;
    case "usage":
      state.totals.promptTokens += event.usage.promptTokens || 0;
      state.totals.completionTokens += event.usage.completionTokens || 0;
      state.totals.cacheReadTokens += event.usage.cacheReadTokens ?? 0;
      state.totals.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0;
      if (event.performance) {
        const step = event.performance.stepDurationMs;
        const tool = event.performance.toolDurationMs;
        const ttfo = event.performance.timeToFirstOutputMs;
        if (typeof step === "number" && Number.isFinite(step)) {
          state.performance.stepDurationMs += Math.max(0, step);
        }
        if (typeof tool === "number" && Number.isFinite(tool)) {
          state.performance.toolDurationMs += Math.max(0, tool);
        }
        if (
          typeof ttfo === "number" &&
          Number.isFinite(ttfo) &&
          state.performance.timeToFirstOutputMs === null
        ) {
          state.performance.timeToFirstOutputMs = Math.max(0, ttfo);
        }
      }
      break;
    case "state_changed":
      safeWrite(() =>
        writer.write({ type: "data-sync", transient: true, data: { changes: event.changes } }),
      );
      break;
    case "user_question":
      safeWrite(() =>
        writer.write({
          type: "data-user_question",
          transient: true,
          data: { question: event.question },
        }),
      );
      break;
    default:
      break;
  }
}

function writeTextDelta(
  writer: UIMessageStreamWriter,
  state: AgentStreamWriterState,
  text: string,
): void {
  if (state.openReasoningId) {
    writer.write({ type: "reasoning-end", id: state.openReasoningId });
    state.openReasoningId = null;
  }
  if (!state.openTextId) {
    state.openTextId = `txt-${state.blockSeq++}`;
    writer.write({ type: "text-start", id: state.openTextId });
  }
  writer.write({ type: "text-delta", id: state.openTextId, delta: text });
}

function writeReasoningDelta(
  writer: UIMessageStreamWriter,
  state: AgentStreamWriterState,
  text: string,
): void {
  if (state.openTextId) {
    writer.write({ type: "text-end", id: state.openTextId });
    state.openTextId = null;
  }
  if (!state.openReasoningId) {
    state.openReasoningId = `rsn-${state.blockSeq++}`;
    writer.write({ type: "reasoning-start", id: state.openReasoningId });
  }
  writer.write({ type: "reasoning-delta", id: state.openReasoningId, delta: text });
}

/** Close any open text/reasoning run so the next delta starts a new UI part. */
export function closeOpenStreamBlocks(
  writer: UIMessageStreamWriter,
  state: AgentStreamWriterState,
): void {
  if (state.openTextId) {
    writer.write({ type: "text-end", id: state.openTextId });
    state.openTextId = null;
  }
  if (state.openReasoningId) {
    writer.write({ type: "reasoning-end", id: state.openReasoningId });
    state.openReasoningId = null;
  }
}

/** Emit the per-turn usage metadata and the terminal finish chunk. */
export function writeAgentTurnFinish(
  writer: UIMessageStreamWriter,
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
  safeWrite(() => closeOpenStreamBlocks(writer, state));
  safeWrite(() =>
    writer.write({
      type: "message-metadata",
      messageMetadata: {
        usages: [agentUsageAnnotation(state, db, projectId, modelOverride)],
      },
    }),
  );
  safeWrite(() => writer.write({ type: "finish" }));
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
    performance: {
      stepDurationMs: state.performance.stepDurationMs,
      toolDurationMs: state.performance.toolDurationMs,
      timeToFirstOutputMs: state.performance.timeToFirstOutputMs,
    },
  };
}

export function truncateAgentResult(result: unknown): unknown {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text && text.length > 2000) return `${text.slice(0, 2000)}… (truncated)`;
  return result;
}

function isToolResultErrorValue(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.prototype.hasOwnProperty.call(result, "error");
}

function extractToolErrorCode(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const error = (result as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}
