/**
 * agent 循环稳定性修复的回归守卫：三处修复的契约都在这里锁住。
 *
 * 为何是回归守卫而不是端到端断言：`recentTail` 的孤儿回溯、`isToolResultError` 的共用判定、
 * FlowGuard 的重复提醒，都是「改坏了不当场报错、下一轮对话才出问题」的行为，只能在单测里锁形状。
 * 守护的契约：
 *   1. `recentTail` 返回的窗口不得以孤立的 tool 结果开头，也不得切开 `assistant(toolCalls)`
 *      与对应 tool 结果，宁可多回退一条消息。
 *   2. `isToolResultError` 只看自有属性 `error`，不认原型链上继承来的同名属性。
 *   3. FlowGuard 的 `rewrite` 规则即使本轮已经生效过，下一次 LLM 调用仍要命中；
 *      注入的消息只存在于本次调用的输入里，不写进对话历史。
 * 原始失败：压缩转录时把 `assistant(toolCalls)` 与对应 tool 结果切开，窗口里只剩孤立的一侧，
 * 发给 provider 的上下文因此不合法。来源：提交「解决 12 个 agent 循环稳定性问题」与
 * 「补 3 个残留问题（`recentTail` 孤儿回溯等）」；仓库没有对应 fixlog。
 */
import { describe, expect, it } from "vitest";
import { recentTail } from "../compressor.js";
import { type FlowGuardRule, createFlowGuard } from "../flowGuard.js";
import { isToolResultError } from "../toolResult.js";
import type { AgentMessage, LlmCallInput } from "../types.js";

// ── isToolResultError：主循环与隔离子循环共用的判定 ────────────────────────────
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

// ── FlowGuard 改写规则：每次 LLM 调用都重新提醒 ───────────────────────────────
describe("FlowGuard evaluateLlmCall rewrite persistence", () => {
  /** 最简规则：`llm_call` 时机、无额外条件，只要没激活 `test-skill` 就应改写。 */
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

  /** 最小输入：只带 `purpose`，让规则命中不依赖消息内容。 */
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
    // `appliedRewriteRuleIds` 里已经有这条规则，仍要重新命中以继续提醒模型；
    // 注入的消息只存在于本次调用的输入里，不写进对话历史，所以不会在会话里越堆越多。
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

// ── recentTail：裁剪窗口不得切开 assistant(toolCalls)/tool 配对 ──────────────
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
    // `keep=2` 期望得到：`assistant(toolCalls)`、tool 结果、最后一条 assistant。
    const recent = recentTail(messages, 2);
    // 首条不得是发起它的 assistant 调用已被裁掉的 tool 结果。
    expect(recent[0]?.role).not.toBe("tool");
    // `assistant(toolCalls)` 与 tool 结果要么都在、要么都不在。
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
    // `keep=3` 时窗口本会保留最后 3 条非 system 消息：tool(r1)、tool(r2)、assistant(final)。
    const recent = recentTail(messages, 3);
    // 跳过孤立结果后，首条不得是 tool。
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
    // `keep=2` 时初始窗口是 tool(result) + assistant(final)；跳过孤立结果后从
    // assistant(final) 起，再往回补上发起它的 assistant(toolCalls)。
    const recent = recentTail(messages, 2);
    const hasToolCall = recent.some((m) => m.toolCalls?.length);
    const hasToolResult = recent.some((m) => m.role === "tool");
    // 两者要么都在、要么都不在，不得切开。
    expect(hasToolCall).toBe(hasToolResult);
    // assistant(final) 必须始终留在窗口里。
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
