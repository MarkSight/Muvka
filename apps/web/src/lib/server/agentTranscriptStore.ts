import type { SessionEvent } from "@markartland/agent";
import {
  type AgentTranscriptSnapshot,
  type AgentTranscriptUsage,
  applyAgentTranscriptEvent,
  finishAgentTranscriptTurn,
  persistedAgentTranscript,
} from "./agentTranscript";

export function createAgentTranscriptPersistence(options: {
  initial: AgentTranscriptSnapshot;
  save: (snapshot: ReturnType<typeof persistedAgentTranscript>) => void;
  throttleMs?: number;
}) {
  let snapshot = options.initial;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const throttleMs = options.throttleMs ?? 200;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    options.save(persistedAgentTranscript(snapshot));
  };

  const schedule = () => {
    if (timer) return;
    timer = setTimeout(flush, throttleMs);
  };

  return {
    record(
      event: SessionEvent,
      eventOptions: { displayToolResult?: unknown; usage?: AgentTranscriptUsage } = {},
    ) {
      snapshot = applyAgentTranscriptEvent(snapshot, event, eventOptions);
      if (
        event.type === "assistant_delta" ||
        event.type === "reasoning_delta" ||
        event.type === "assistant_text"
      ) {
        schedule();
      } else if (
        event.type === "turn_started" ||
        event.type === "tool_call" ||
        event.type === "tool_result" ||
        event.type === "approval" ||
        event.type === "user_question" ||
        event.type === "usage"
      ) {
        flush();
      }
    },
    finish(outcome: Parameters<typeof finishAgentTranscriptTurn>[1]) {
      snapshot = finishAgentTranscriptTurn(snapshot, outcome);
      flush();
    },
    flush,
    snapshot() {
      return snapshot;
    },
  };
}
