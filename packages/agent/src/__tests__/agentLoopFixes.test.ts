import { describe, expect, it } from "vitest";
import {
  type FlowGuardRule,
  createFlowGuard,
} from "../flowGuard.js";
import { isToolResultError } from "../toolResult.js";
import type { AgentMessage, LlmCallInput } from "../types.js";
import { recentTail } from "../compressor.js";

// ---------------------------------------------------------------------------
// isToolResultError (P1-11: shared utility)
// ---------------------------------------------------------------------------
describe("isToolResultError", () => {
  it("returns true for objects with own error property", () => {
    expect(isToolResultError({ error: "boom" })).toBe(true);
  });
  it("returns false for null / undefined / primitives", () => {
    expect(isToolResultError(null)).toBe(false);
    expect(isToolResultError(undefined)).toBe(false);
    expect(isToolResultError("ok")).toBe(false);
    expect(isToolResultError(42)).toBe(false);
  });
  it("returns false for objects without own error property", () => {
    const obj = Object.create({ error: "inherited" });
    expect(isToolResultError(obj)).toBe(false);
    expect(isToolResultError({ data: "fine" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// FlowGuard rewrite persistence (P0-12 verification: rules re-fire to remind
// the model on every LLM call; the injected message is transient and not
// persisted into conversation history, so no conversation-level duplication.)
// ---------------------------------------------------------------------------
describe("FlowGuard evaluateLlmCall rewrite persistence", () => {
  const rules: FlowGuardRule[] = [
    {
      id: "test.rewrite",
      scope: "llm_call",
      when: { purpose: "agent_turn" },
      requireAnySkill: ["test-skill"],
      onMissing: "rewrite",
      instruction: "Invoke test-skill first.",
    },
  ];

  const baseInput: LlmCallInput = {
    system: "test",
    messages: [],
    tools: [],
    purpose: "agent_turn",
  };

  it("fires rewrite when skill is missing, even if previously applied", () => {
    const guard = createFlowGuard({ rules });
    const decision = guard.evaluateLlmCall(baseInput, {
      invokedSkills: new Set<string>(),
      appliedRewriteRuleIds: new Set(["test.rewrite"]),
    });
    // The rule re-fires to keep reminding the model; the injected message
    // is transient (per-call input only, not persisted to history).
    expect(decision.action).toBe("rewrite");
  });

  it("passes when the required skill HAS been invoked", () => {
    const guard = createFlowGuard({ rules });
    const decision = guard.evaluateLlmCall(baseInput, {
      invokedSkills: new Set(["test-skill"]),
      appliedRewriteRuleIds: new Set<string>(),
    });
    expect(decision.action).toBe("pass");
  });
});

// ---------------------------------------------------------------------------
// recentTail (P1-5: protect assistant/toolCalls pairs)
// ---------------------------------------------------------------------------
describe("recentTail", () => {
  it("does not split an assistant(toolCalls)/tool(results) pair", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "calling tools",
        toolCalls: [{ id: "c1", name: "tool_a", arguments: {} }],
      },
      { role: "tool", content: "result", toolCallId: "c1", toolName: "tool_a" },
      { role: "assistant", content: "done" },
    ];
    // keep=2 should give: assistant(toolCalls) + tool + assistant
    const recent = recentTail(messages, 2);
    // The first entry must NOT be a tool result whose call is outside
    expect(recent[0]?.role).not.toBe("tool");
    // The assistant(toolCalls) + tool pair must both be present or both absent
    const hasToolCall = recent.some((m) => m.toolCalls?.length);
    const hasToolResult = recent.some((m) => m.role === "tool");
    expect(hasToolCall).toBe(hasToolResult);
  });

  it("drops assistant+tool block when results would be orphaned", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "msg1" },
      { role: "assistant", content: "msg2" },
      { role: "user", content: "msg3" },
      {
        role: "assistant",
        content: "calling",
        toolCalls: [
          { id: "c1", name: "x", arguments: {} },
          { id: "c2", name: "y", arguments: {} },
        ],
      },
      { role: "tool", content: "r1", toolCallId: "c1", toolName: "x" },
      { role: "tool", content: "r2", toolCallId: "c2", toolName: "y" },
      { role: "assistant", content: "final" },
    ];
    // keep=3 → window tries to keep last 3 non-system: tool(r1), tool(r2), assistant(final)
    const recent = recentTail(messages, 3);
    // Should not start with an orphaned tool result
    expect(recent[0]?.role).not.toBe("tool");
    expect(recent.length).toBeGreaterThan(0);
  });

  it("backs up to include parent assistant(toolCalls) after skipping orphaned tool results", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "msg1" },
      { role: "assistant", content: "msg2" },
      {
        role: "assistant",
        content: "calling tools",
        toolCalls: [{ id: "c1", name: "x", arguments: {} }],
      },
      { role: "tool", content: "result", toolCallId: "c1", toolName: "x" },
      { role: "assistant", content: "final" },
    ];
    // keep=2 → initial window: tool(result), assistant(final)
    // After skip: start at assistant(final). Back up to include parent assistant(toolCalls).
    const recent = recentTail(messages, 2);
    const hasToolCall = recent.some((m) => m.toolCalls?.length);
    const hasToolResult = recent.some((m) => m.role === "tool");
    // Either both present or both absent — never split
    expect(hasToolCall).toBe(hasToolResult);
    // The assistant(final) should always be included
    expect(recent.some((m) => m.content === "final")).toBe(true);
  });

  it("returns all non-system messages when fewer than keep", () => {
    const messages: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    const recent = recentTail(messages, 10);
    expect(recent).toHaveLength(2);
  });
});
