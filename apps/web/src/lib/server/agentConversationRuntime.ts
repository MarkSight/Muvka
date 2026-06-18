import type { SessionEvent } from "@markartland/agent";

export interface AgentTranscriptMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts?: AgentTranscriptPart[];
}

type AgentTranscriptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; reasoning: string }
  | {
      type: "tool-invocation";
      toolInvocation: {
        toolCallId: string;
        toolName: string;
        args: unknown;
        state: "call" | "result";
        result?: unknown;
      };
    };

interface ActiveTurn {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  startedAt: number;
  events: SessionEvent[];
  settled: Promise<void>;
}

interface BeginOptions {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  settled?: Promise<void>;
}

function turnKey(projectId: string, sessionId: string) {
  return `${projectId}:${sessionId}`;
}

export function createAgentTurnRegistry() {
  const activeTurns = new Map<string, ActiveTurn>();

  return {
    begin(options: BeginOptions): ActiveTurn & { previous?: ActiveTurn } {
      const key = turnKey(options.projectId, options.sessionId);
      const previous = activeTurns.get(key);
      previous?.controller.abort();
      const turn: ActiveTurn = {
        projectId: options.projectId,
        sessionId: options.sessionId,
        controller: options.controller,
        settled: options.settled ?? Promise.resolve(),
        startedAt: Date.now(),
        events: [],
      };
      activeTurns.set(key, turn);
      return { ...turn, previous };
    },
    record(projectId: string, sessionId: string, event: SessionEvent): void {
      activeTurns.get(turnKey(projectId, sessionId))?.events.push(event);
    },
    finish(projectId: string, sessionId: string, controller: AbortController): void {
      const key = turnKey(projectId, sessionId);
      if (activeTurns.get(key)?.controller === controller) activeTurns.delete(key);
    },
    cancel(projectId: string, sessionId?: string | null): void {
      if (sessionId) {
        activeTurns.get(turnKey(projectId, sessionId))?.controller.abort();
        return;
      }
      for (const turn of activeTurns.values()) {
        if (turn.projectId === projectId) turn.controller.abort();
      }
    },
    snapshot(projectId: string, sessionId: string): ActiveTurn | null {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      return turn ? { ...turn, events: [...turn.events] } : null;
    },
  };
}

export const agentTurnRegistry = createAgentTurnRegistry();

export function transcriptFromActiveEvents(
  messages: AgentTranscriptMessage[],
  events: SessionEvent[],
): AgentTranscriptMessage[] {
  const parts: AgentTranscriptPart[] = [];
  let text = "";
  // assistant_delta and assistant_text are mutually exclusive: delta is the
  // streaming form, text is the non-streaming fallback. Track which was seen
  // to prevent the text being counted twice when both events are present.
  let sawAssistantDelta = false;

  for (const event of events) {
    switch (event.type) {
      case "assistant_delta":
        sawAssistantDelta = true;
        text += event.text;
        upsertTextPart(parts, text);
        break;
      case "assistant_text":
        if (!sawAssistantDelta) {
          text += event.text;
          upsertTextPart(parts, text);
        }
        break;
      case "reasoning_delta":
        upsertReasoningPart(parts, event.text);
        break;
      case "tool_call":
        parts.push({
          type: "tool-invocation",
          toolInvocation: {
            toolCallId: event.call.id,
            toolName: event.call.name,
            args: event.call.arguments,
            state: "call",
          },
        });
        break;
      case "tool_result":
        attachToolResult(parts, event.callId, event.result);
        break;
      default:
        break;
    }
  }

  if (parts.length === 0) return messages;
  return [
    ...messages,
    {
      id: `active-assistant-${messages.length + 1}`,
      role: "assistant",
      content: text,
      parts,
    },
  ];
}

function upsertTextPart(parts: AgentTranscriptPart[], text: string) {
  const tail = parts[parts.length - 1];
  if (tail?.type === "text") {
    tail.text = text;
    return;
  }
  parts.push({ type: "text", text });
}

function upsertReasoningPart(parts: AgentTranscriptPart[], text: string) {
  const tail = parts[parts.length - 1];
  if (tail?.type === "reasoning") {
    tail.reasoning += text;
    return;
  }
  parts.push({ type: "reasoning", reasoning: text });
}

function attachToolResult(parts: AgentTranscriptPart[], callId: string, result: unknown) {
  const part = parts.find(
    (item) => item.type === "tool-invocation" && item.toolInvocation.toolCallId === callId,
  );
  if (part?.type !== "tool-invocation") return;
  part.toolInvocation = { ...part.toolInvocation, state: "result", result };
}
