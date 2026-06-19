import { describe, expect, it, vi } from "vitest";
import { beginAgentTranscriptTurn, normalizeAgentTranscript } from "./agentTranscript";
import { createAgentTranscriptPersistence } from "./agentTranscriptStore";

describe("agent transcript persistence", () => {
  it("persists structural events immediately and coalesces text deltas", () => {
    vi.useFakeTimers();
    const saved: unknown[] = [];
    const initial = beginAgentTranscriptTurn(normalizeAgentTranscript([]), {
      turnId: "turn-1",
      content: "start",
      startedAt: 1,
    });
    const persistence = createAgentTranscriptPersistence({
      initial,
      save: (snapshot) => saved.push(snapshot),
      throttleMs: 100,
    });

    persistence.record({ type: "assistant_delta", text: "a" });
    persistence.record({ type: "assistant_delta", text: "b" });
    expect(saved).toHaveLength(0);

    vi.advanceTimersByTime(100);
    expect(saved).toHaveLength(1);

    persistence.record({
      type: "tool_call",
      call: { id: "call-1", name: "inspect", arguments: {} },
    });
    expect(saved).toHaveLength(2);

    persistence.finish({ state: "failed", finishedAt: 2, error: "boom" });
    expect(saved).toHaveLength(3);
    expect(saved.at(-1)).toMatchObject({
      turn: { state: "failed", error: "boom" },
      messages: [{ role: "user" }, { role: "assistant", content: "ab" }],
    });
    vi.useRealTimers();
  });
});
