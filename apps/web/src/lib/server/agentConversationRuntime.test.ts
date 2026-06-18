import { describe, expect, it } from "vitest";
import { createAgentTurnRegistry, transcriptFromActiveEvents } from "./agentConversationRuntime";

describe("agent conversation runtime contract", () => {
  it("keeps active turns isolated by conversation session, not only project", async () => {
    const registry = createAgentTurnRegistry();
    const first = new AbortController();
    const second = new AbortController();

    registry.begin({ projectId: "p1", sessionId: "s1", controller: first });
    registry.begin({ projectId: "p1", sessionId: "s2", controller: second });

    expect(first.signal.aborted).toBe(false);
    expect(second.signal.aborted).toBe(false);

    registry.begin({ projectId: "p1", sessionId: "s1", controller: new AbortController() });

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  it("reconstructs an active assistant transcript from buffered reasoning, tool, and text events", () => {
    const messages = transcriptFromActiveEvents(
      [{ id: "history-1", role: "user", content: "continue" }],
      [
        { type: "turn_started" },
        { type: "reasoning_delta", text: "checking state" },
        {
          type: "tool_call",
          call: { id: "call_1", name: "read_project_state", arguments: { kind: "chapters" } },
        },
        { type: "tool_result", callId: "call_1", result: { chapters: 2 } },
        { type: "assistant_delta", text: "I found two chapters." },
      ],
    );

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: "assistant", content: "I found two chapters." });
    expect(messages[1]?.parts).toEqual([
      { type: "reasoning", reasoning: "checking state" },
      {
        type: "tool-invocation",
        toolInvocation: {
          toolCallId: "call_1",
          toolName: "read_project_state",
          args: { kind: "chapters" },
          state: "result",
          result: { chapters: 2 },
        },
      },
      { type: "text", text: "I found two chapters." },
    ]);
  });

  it("does not duplicate text when both assistant_delta and assistant_text events arrive", () => {
    // Some providers emit streaming deltas AND a final full-text event.
    // Only the delta content should appear in the transcript.
    const messages = transcriptFromActiveEvents(
      [],
      [
        { type: "assistant_delta", text: "Hello " },
        { type: "assistant_delta", text: "world." },
        // Non-streaming fallback: should be ignored because deltas were seen.
        { type: "assistant_text", text: "Hello world." },
      ],
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe("Hello world.");
  });

  it("uses assistant_text as sole content when no deltas arrived (non-streaming provider)", () => {
    const messages = transcriptFromActiveEvents(
      [],
      [{ type: "assistant_text", text: "Complete reply." }],
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe("Complete reply.");
  });
});
