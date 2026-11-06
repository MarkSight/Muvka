import { describe, expect, it } from "vitest";
import {
  type AgentConversationItem,
  agentAttentionEventKey,
  agentAttentionEvents,
  agentAttentionSnapshot,
  hasAgentAttentionWork,
} from "./agentAttentionEvents";

function item(
  id: string,
  state: NonNullable<AgentConversationItem["turn"]>["state"] | null,
  options: { active?: boolean; turnId?: string; pending?: "approval" | "question" | null } = {},
): AgentConversationItem {
  return {
    id,
    title: `title-${id}`,
    active: options.active ?? false,
    turn: state
      ? {
          id: options.turnId ?? "turn-1",
          state,
          finishedAt: null,
          pending: options.pending ?? null,
        }
      : null,
  };
}

describe("agentAttentionEvents", () => {
  it("emits nothing for the baseline snapshot", () => {
    expect(agentAttentionEvents(null, [item("a", "completed")])).toEqual([]);
  });

  it("reports a reply when a running turn completes", () => {
    const previous = agentAttentionSnapshot([item("a", "running", { active: true })]);
    expect(agentAttentionEvents(previous, [item("a", "completed")])).toEqual([
      { kind: "agent_replied", sessionId: "a", turnId: "turn-1", title: "title-a" },
    ]);
  });

  it("does not repeat a completed turn that was already completed", () => {
    const previous = agentAttentionSnapshot([item("a", "completed")]);
    expect(agentAttentionEvents(previous, [item("a", "completed")])).toEqual([]);
  });

  it("reports a reply when the turn id changed between polls", () => {
    const previous = agentAttentionSnapshot([item("a", "completed", { turnId: "turn-1" })]);
    const events = agentAttentionEvents(previous, [item("a", "completed", { turnId: "turn-2" })]);
    expect(events.map((event) => event.kind)).toEqual(["agent_replied"]);
  });

  it("maps waiting_input to approval or question by the pending kind", () => {
    const previous = agentAttentionSnapshot([
      item("a", "running", { active: true }),
      item("b", "running", { active: true }),
    ]);
    const events = agentAttentionEvents(previous, [
      item("a", "waiting_input", { pending: "approval" }),
      item("b", "waiting_input", { pending: "question" }),
    ]);
    expect(events.map((event) => [event.sessionId, event.kind])).toEqual([
      ["a", "agent_needs_approval"],
      ["b", "agent_has_question"],
    ]);
  });

  it("reports failed and interrupted turns but not cancelled ones", () => {
    const previous = agentAttentionSnapshot([
      item("a", "running", { active: true }),
      item("b", "running", { active: true }),
      item("c", "running", { active: true }),
    ]);
    const events = agentAttentionEvents(previous, [
      item("a", "failed"),
      item("b", "interrupted"),
      item("c", "cancelled"),
    ]);
    expect(events.map((event) => [event.sessionId, event.kind])).toEqual([
      ["a", "agent_failed"],
      ["b", "agent_failed"],
    ]);
  });

  it("ignores sessions that were not in the previous snapshot and sessions without a turn", () => {
    const previous = agentAttentionSnapshot([item("a", "running", { active: true })]);
    expect(agentAttentionEvents(previous, [item("x", "completed"), item("a", null)])).toEqual([]);
  });

  it("builds a stable dedupe key per session, turn and kind", () => {
    expect(
      agentAttentionEventKey({ kind: "agent_replied", sessionId: "a", turnId: "t", title: "x" }),
    ).toBe("a:t:agent_replied");
  });

  it("detects work that needs background polling", () => {
    expect(hasAgentAttentionWork([item("a", "completed")])).toBe(false);
    expect(hasAgentAttentionWork([item("a", "completed", { active: true })])).toBe(true);
    expect(hasAgentAttentionWork([item("a", "waiting_input", { pending: "approval" })])).toBe(true);
  });
});
