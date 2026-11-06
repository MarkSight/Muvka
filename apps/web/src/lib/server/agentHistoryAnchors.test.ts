import type { AgentMessage } from "@muvka/agent";
import { describe, expect, it } from "vitest";
import {
  messageActionAvailability,
  resolveBranchAnchor,
  resolveEditAnchor,
} from "./agentHistoryAnchors";
import type { AgentTranscriptMessage, AgentTranscriptSnapshot } from "./agentTranscript";

const SYSTEM: AgentMessage = { role: "system", content: "sys" };

function head(turnId: string): AgentMessage {
  return { role: "user", content: `q-${turnId}`, turnId };
}

function assistant(text: string): AgentMessage {
  return { role: "assistant", content: text };
}

function tmsg(
  id: string,
  role: "user" | "assistant",
  origin?: "steer" | "not_sent",
): AgentTranscriptMessage {
  return { id, role, content: id, ...(origin ? { origin } : {}) };
}

function snapshot(
  messages: AgentTranscriptMessage[],
  turn: AgentTranscriptSnapshot["turn"] = null,
): AgentTranscriptSnapshot {
  return {
    version: 1,
    messages,
    pendingUserQuestion: null,
    turn,
    revision: 1,
    roundHasAssistantDelta: false,
  };
}

const done = (id: string) => ({ id, state: "completed" as const, startedAt: 1 });

// 三轮：t1（含一条引导）、t2、t3
const provider: AgentMessage[] = [
  SYSTEM,
  head("t1"),
  assistant("a1"),
  { role: "user", content: "steer", turnId: "t1", steerId: "aqi_1" },
  assistant("a1b"),
  head("t2"),
  assistant("a2"),
  head("t3"),
  assistant("a3"),
];
const transcript = snapshot(
  [
    tmsg("t1-user", "user"),
    tmsg("t1-assistant", "assistant"),
    tmsg("t1-user-2", "user", "steer"),
    tmsg("t1-assistant-2", "assistant"),
    tmsg("t2-user", "user"),
    tmsg("t2-assistant", "assistant"),
    tmsg("t3-user", "user"),
    tmsg("t3-assistant", "assistant"),
  ],
  done("t3"),
);

describe("resolveEditAnchor", () => {
  it("轮次首条可用，返回两域下标", () => {
    expect(resolveEditAnchor(provider, transcript, "t2-user")).toEqual({
      ok: true,
      turnId: "t2",
      transcriptIndex: 4,
      providerIndex: 5,
    });
  });

  it("引导 / 助手消息是 not_turn_head，找不到是 message_not_found", () => {
    expect(resolveEditAnchor(provider, transcript, "t1-user-2")).toEqual({
      ok: false,
      reason: "not_turn_head",
    });
    expect(resolveEditAnchor(provider, transcript, "t2-assistant")).toEqual({
      ok: false,
      reason: "not_turn_head",
    });
    expect(resolveEditAnchor(provider, transcript, "nope")).toEqual({
      ok: false,
      reason: "message_not_found",
    });
  });

  it("未发送消息是 not_turn_head", () => {
    const withNotSent = snapshot([...transcript.messages, tmsg("t3-user-2", "user", "not_sent")]);
    expect(resolveEditAnchor(provider, withNotSent, "t3-user-2")).toEqual({
      ok: false,
      reason: "not_turn_head",
    });
  });

  it("压缩后 provider 里没有该轮首条且含摘要：compacted；无摘要或无 turnId 的旧历史：unanchored", () => {
    const compacted: AgentMessage[] = [
      SYSTEM,
      { role: "user", content: "summary", compressedSummary: true },
      head("t3"),
      assistant("a3"),
    ];
    expect(resolveEditAnchor(compacted, transcript, "t2-user")).toEqual({
      ok: false,
      reason: "compacted",
    });
    const legacyProvider: AgentMessage[] = [
      SYSTEM,
      { role: "user", content: "old" },
      assistant("old a"),
    ];
    const legacyTranscript = snapshot([tmsg("history-1", "user"), tmsg("history-2", "assistant")]);
    expect(resolveEditAnchor(legacyProvider, legacyTranscript, "history-1")).toEqual({
      ok: false,
      reason: "unanchored",
    });
    expect(resolveEditAnchor(legacyProvider, transcript, "t2-user")).toEqual({
      ok: false,
      reason: "unanchored",
    });
  });
});

describe("resolveBranchAnchor", () => {
  it("最后一轮整段，不需要锚点（即便 provider 无 turnId）", () => {
    expect(resolveBranchAnchor(provider, transcript, "t3-assistant")).toEqual({
      ok: true,
      turnId: "t3",
      transcriptCut: transcript.messages.length,
      providerCut: provider.length,
    });
    const legacyProvider: AgentMessage[] = [
      SYSTEM,
      { role: "user", content: "old" },
      assistant("x"),
    ];
    const legacy = snapshot([tmsg("history-1", "user"), tmsg("history-2", "assistant")]);
    expect(resolveBranchAnchor(legacyProvider, legacy, "history-2")).toMatchObject({
      ok: true,
      transcriptCut: 2,
      providerCut: 3,
    });
  });

  it("中间轮按下一轮首条切，引导属于所在轮", () => {
    expect(resolveBranchAnchor(provider, transcript, "t1-assistant-2")).toEqual({
      ok: true,
      turnId: "t1",
      transcriptCut: 4,
      providerCut: 5,
    });
    expect(resolveBranchAnchor(provider, transcript, "t2-assistant")).toEqual({
      ok: true,
      turnId: "t2",
      transcriptCut: 6,
      providerCut: 7,
    });
  });

  it("下一轮首条在 provider 里找不到：compacted / unanchored", () => {
    const compacted: AgentMessage[] = [
      SYSTEM,
      { role: "user", content: "summary", compressedSummary: true },
      assistant("tail"),
    ];
    expect(resolveBranchAnchor(compacted, transcript, "t2-assistant")).toEqual({
      ok: false,
      reason: "compacted",
    });
    expect(resolveBranchAnchor([SYSTEM], transcript, "t2-assistant")).toEqual({
      ok: false,
      reason: "unanchored",
    });
  });

  it("当前 running / waiting_input 轮：active_turn", () => {
    const running = { ...transcript, turn: { id: "t3", state: "running" as const, startedAt: 1 } };
    expect(resolveBranchAnchor(provider, running, "t3-assistant")).toEqual({
      ok: false,
      reason: "active_turn",
    });
    const waiting = {
      ...transcript,
      turn: { id: "t3", state: "waiting_input" as const, startedAt: 1 },
    };
    expect(resolveBranchAnchor(provider, waiting, "t3-assistant")).toEqual({
      ok: false,
      reason: "active_turn",
    });
    expect(resolveBranchAnchor(provider, running, "t2-assistant")).toMatchObject({ ok: true });
  });

  it("消息不存在：message_not_found", () => {
    expect(resolveBranchAnchor(provider, transcript, "zzz")).toEqual({
      ok: false,
      reason: "message_not_found",
    });
  });
});

describe("messageActionAvailability", () => {
  it("只给用户首条算 edit、每轮最后一条助手消息算 branch，其余省略", () => {
    const map = messageActionAvailability(provider, transcript);
    expect(map.get("t2-user")).toEqual({ edit: true });
    expect(map.get("t1-user-2")).toBeUndefined();
    expect(map.get("t1-assistant")).toBeUndefined();
    expect(map.get("t1-assistant-2")).toEqual({ branch: true });
    expect(map.get("t3-assistant")).toEqual({ branch: true });
  });

  it("不可用时给出原因", () => {
    const running = { ...transcript, turn: { id: "t3", state: "running" as const, startedAt: 1 } };
    expect(messageActionAvailability(provider, running).get("t3-assistant")).toEqual({
      branch: "active_turn",
    });
    const legacy = snapshot([tmsg("history-1", "user"), tmsg("history-2", "assistant")]);
    expect(messageActionAvailability([SYSTEM], legacy).get("history-1")).toEqual({
      edit: "unanchored",
    });
  });
});
