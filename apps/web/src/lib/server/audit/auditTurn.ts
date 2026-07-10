import type { ProjectStateAccess } from "@markartland/agent";
import type { SessionEvent } from "@markartland/agent";
import type { AuditOwner, AuditTraceHandle } from "./auditOwner";

/**
 * Bridges a chat turn's live `SessionEvent` stream into the audit owner. This
 * is the same chokepoint the SSE writer subscribes to, so the audit captures
 * exactly what the turn produced: deltas, tool calls, FULL (untruncated) tool
 * results, usage, state changes, skill starts, user questions.
 *
 * Critically, the streamed assistant text is accumulated here so that even a
 * truncated/aborted/failed turn flushes everything produced before the failure
 * — call {@link finalizeStreamedText} from BOTH the success and error paths
 * before closing the trace.
 *
 * Every handler is self-contained: `session.emit()` does NOT isolate subscriber
 * errors, so a throw here would abort the turn. Auditing must never do that.
 */
export function createAuditTurnListener(
  audit: AuditOwner,
  trace: AuditTraceHandle,
): { listener: (event: SessionEvent) => void; finalizeStreamedText: () => void } {
  let streamed = "";
  let sawDelta = false;

  const listener = (event: SessionEvent): void => {
    try {
      switch (event.type) {
        case "assistant_delta":
          streamed += event.text;
          sawDelta = true;
          break;
        case "assistant_text":
          // Non-streaming fallback path: capture the final text directly.
          if (!sawDelta) audit.event("assistant_text", { text: event.text }, { trace });
          break;
        case "reasoning_delta":
          // Reasoning deltas are captured in aggregate via model_call rounds;
          // skip per-delta noise here to keep the event log readable.
          break;
        case "skill_started":
          audit.event("skill_started", { skillName: event.skillName }, { trace });
          break;
        case "workflow_route":
          audit.event(
            "workflow_route",
            {
              stage: event.route.stage,
              surface: event.route.surface,
              role: event.route.role,
              completion: event.route.completionContract,
              missingPrerequisites: event.route.missingPrerequisites,
              evidence: event.route.evidence,
            },
            { trace },
          );
          break;
        case "flow_guard":
          audit.event(
            `guard_${event.action}`,
            {
              matchedRules: event.matchedRules,
              code: event.code ?? null,
              reasons: event.reasons ?? [],
            },
            { trace },
          );
          break;
        case "tool_call":
          audit.event(
            "tool_call",
            { callId: event.call.id, name: event.call.name, arguments: event.call.arguments },
            { trace },
          );
          break;
        case "tool_result":
          // The FULL untruncated result — distinct from the transcript's
          // truncateAgentResult display copy.
          audit.event("tool_result", { callId: event.callId, result: event.result }, { trace });
          break;
        case "state_changed":
          audit.event("state_changed", { changes: event.changes }, { trace });
          break;
        case "user_question":
          audit.event("user_question", { question: event.question }, { trace });
          break;
        case "usage":
          audit.event("usage", { usage: event.usage }, { trace });
          break;
        default:
          break;
      }
    } catch {
      // observer isolation — never break the turn
    }
  };

  const finalizeStreamedText = (): void => {
    try {
      if (sawDelta && streamed.length > 0) {
        audit.event("assistant_text", { text: streamed, streamed: true }, { trace });
      }
    } catch {
      // observer isolation
    }
  };

  return { listener, finalizeStreamedText };
}

const READ_PREVIEW_LIMIT = 4000;

/**
 * Wrap a {@link ProjectStateAccess} so every read/write the agent performs is
 * audited against the current trace ("which system state did it read?", "what
 * structure came back?"). Reads store kind/query + size + a bounded preview;
 * writes store the full result. Auditing is best-effort and never alters the
 * value the agent receives, nor throws.
 */
export function auditedStateAccess(
  audit: AuditOwner,
  state: ProjectStateAccess,
): ProjectStateAccess {
  return {
    ...state,
    async read(kind, query) {
      const result = await state.read(kind, query);
      try {
        const text = typeof result === "string" ? result : JSON.stringify(result);
        const size = text ? text.length : 0;
        audit.event("state_read", {
          kind,
          query: query ?? {},
          resultSize: size,
          resultPreview:
            size > READ_PREVIEW_LIMIT ? `${text.slice(0, READ_PREVIEW_LIMIT)}…` : (text ?? null),
          previewTruncated: size > READ_PREVIEW_LIMIT,
        });
      } catch {
        // observer isolation
      }
      return result;
    },
    async write(kind, data, action) {
      const result = await state.write(kind, data, action);
      try {
        audit.event("state_write", { kind, action: action ?? null, result });
      } catch {
        // observer isolation
      }
      return result;
    },
  };
}
