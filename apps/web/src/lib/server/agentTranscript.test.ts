import type { SessionEvent } from "@muvka/agent";
import { describe, expect, it } from "vitest";
import {
  appendAgentTranscriptNotSent,
  beginAgentTranscriptTurn,
  finishAgentTranscriptTurn,
  normalizeAgentTranscript,
  projectAgentTranscriptEvent,
  transcriptMessageTurnId,
  truncateAgentTranscriptAt,
} from "./agentTranscript";

describe("agent presentation transcript", () => {
  it("preserves the submitted message, reasoning, tools, partial text, and failed status", () => {
    let transcript = beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
      turnId: "turn-1",
      content: "开始编写故事骨架",
      startedAt: 100,
    });
    const events: SessionEvent[] = [
      { type: "turn_started" },
      { type: "reasoning_delta", text: "检查项目状态" },
      {
        type: "tool_call",
        call: {
          id: "call-1",
          name: "read_project_state",
          arguments: { kind: "script_episode" },
        },
      },
      { type: "tool_result", callId: "call-1", result: { ok: true } },
      { type: "assistant_delta", text: "已取得资料，继续生成。" },
    ];
    for (const event of events) transcript = projectAgentTranscriptEvent(transcript, event);
    transcript = finishAgentTranscriptTurn(transcript, {
      state: "failed",
      finishedAt: 200,
      error: "provider disconnected",
    });

    expect(transcript.messages).toMatchObject([
      { role: "user", content: "开始编写故事骨架" },
      {
        role: "assistant",
        content: "已取得资料，继续生成。",
        parts: [
          { type: "reasoning", reasoning: "检查项目状态" },
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call-1",
              toolName: "read_project_state",
              state: "result",
              result: { ok: true },
            },
          },
          { type: "text", text: "已取得资料，继续生成。" },
        ],
      },
    ]);
    expect(transcript.turn).toEqual({
      id: "turn-1",
      state: "failed",
      startedAt: 100,
      finishedAt: 200,
      error: "provider disconnected",
    });
  });

  it("keeps text segments on both sides of a tool boundary without duplicating final text", () => {
    let transcript = beginAgentTranscriptTurn(normalizeAgentTranscript([]), {
      turnId: "turn-2",
      content: "continue",
      startedAt: 10,
    });
    for (const event of [
      { type: "assistant_delta" as const, text: "before" },
      {
        type: "tool_call" as const,
        call: { id: "call-2", name: "inspect", arguments: {} },
      },
      { type: "tool_result" as const, callId: "call-2", result: "ok" },
      { type: "assistant_delta" as const, text: "after" },
      { type: "assistant_text" as const, text: "after" },
    ]) {
      transcript = projectAgentTranscriptEvent(transcript, event);
    }

    expect(transcript.messages.at(-1)).toMatchObject({
      content: "beforeafter",
      parts: [
        { type: "text", text: "before" },
        { type: "tool-invocation" },
        { type: "text", text: "after" },
      ],
    });
  });

  it("converts a persisted running turn to interrupted after process recovery", () => {
    const restored = normalizeAgentTranscript({
      version: 1,
      messages: [{ id: "turn-3-user", role: "user", content: "do work" }],
      pendingUserQuestion: null,
      turn: { id: "turn-3", state: "running", startedAt: 100 },
    });
    const interrupted = finishAgentTranscriptTurn(restored, {
      state: "interrupted",
      finishedAt: 300,
    });

    expect(interrupted.messages).toEqual(restored.messages);
    expect(interrupted.turn).toEqual({
      id: "turn-3",
      state: "interrupted",
      startedAt: 100,
      finishedAt: 300,
    });
  });

  it("persists approval parts and restores only explicit approval data", () => {
    let transcript = beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
      turnId: "turn-approval",
      content: "save this",
      startedAt: 100,
    });

    transcript = projectAgentTranscriptEvent(transcript, {
      type: "approval",
      approval: {
        requestId: "req-1",
        status: "requested",
        projectId: "project-1",
        sessionId: "session-1",
        turnId: "turn-approval",
        toolCallId: "call-1",
        toolName: "write_project_state",
        expiresAt: 1783245600000,
      },
    });

    expect(transcript.turn?.state).toBe("waiting_input");
    expect(transcript.messages.at(-1)?.parts).toEqual([
      {
        type: "approval",
        approval: {
          type: "approval",
          requestId: "req-1",
          status: "requested",
          projectId: "project-1",
          sessionId: "session-1",
          turnId: "turn-approval",
          toolCallId: "call-1",
          toolName: "write_project_state",
          expiresAt: 1783245600000,
        },
      },
    ]);

    const restored = normalizeAgentTranscript(transcript);
    expect(restored.messages.at(-1)?.parts).toEqual(transcript.messages.at(-1)?.parts);

    const legacy = normalizeAgentTranscript({
      version: 1,
      messages: [
        {
          id: "legacy-assistant",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              toolInvocation: {
                toolCallId: "call-legacy",
                toolName: "write_project_state",
                args: {},
                state: "call",
              },
            },
          ],
        },
      ],
    });
    expect(legacy.messages.at(-1)?.parts).toEqual([
      {
        type: "tool-invocation",
        toolInvocation: {
          toolCallId: "call-legacy",
          toolName: "write_project_state",
          args: {},
          state: "call",
        },
      },
    ]);
  });
});

describe("D-1005 / D-1007 转写 origin 与锚点", () => {
  it("steer_injected 折叠成 origin=steer 的用户消息，后续助手文本另起一条", () => {
    let transcript = beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
      turnId: "turn-s",
      content: "开始",
      startedAt: 1,
    });
    for (const event of [
      { type: "assistant_delta" as const, text: "先做A" },
      { type: "steer_injected" as const, items: [{ id: "aqi_1", text: "改成竖屏" }] },
      { type: "assistant_delta" as const, text: "收到" },
    ]) {
      transcript = projectAgentTranscriptEvent(transcript, event);
    }
    expect(transcript.messages.map((m) => [m.id, m.role, m.origin, m.content])).toEqual([
      ["turn-s-user", "user", undefined, "开始"],
      ["turn-s-assistant", "assistant", undefined, "先做A"],
      ["turn-s-user-2", "user", "steer", "改成竖屏"],
      ["turn-s-assistant-2", "assistant", undefined, "收到"],
    ]);
    const restored = normalizeAgentTranscript(JSON.parse(JSON.stringify(transcript)));
    expect(restored.messages[2]?.origin).toBe("steer");
  });

  it("origin 非法值在归一化时丢弃", () => {
    const restored = normalizeAgentTranscript({
      version: 1,
      messages: [
        { id: "a-user", role: "user", content: "x", origin: "bogus" },
        { id: "b-user", role: "user", content: "y", origin: "not_sent" },
      ],
    });
    expect(restored.messages[0]).not.toHaveProperty("origin");
    expect(restored.messages[1]?.origin).toBe("not_sent");
  });

  it("appendAgentTranscriptNotSent 追加 origin=not_sent 用户消息、id 唯一、revision 自增且不改原快照", () => {
    const base = beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
      turnId: "turn-n",
      content: "hi",
      startedAt: 1,
    });
    const next = appendAgentTranscriptNotSent(base, {
      turnId: "turn-n",
      items: [
        { id: "aqi_1", text: "第一条" },
        { id: "aqi_2", text: "第二条" },
      ],
    });
    expect(base.messages).toHaveLength(1);
    expect(next.revision).toBe(base.revision + 1);
    expect(next.messages.slice(1).map((m) => [m.id, m.origin, m.content])).toEqual([
      ["turn-n-user-2", "not_sent", "第一条"],
      ["turn-n-user-3", "not_sent", "第二条"],
    ]);
  });

  it("transcriptMessageTurnId 反解 -user / -assistant-2，history-N 返回 null", () => {
    const m = (id: string) => ({ id, role: "user" as const, content: "" });
    expect(transcriptMessageTurnId(m("sess:123-user"))).toBe("sess:123");
    expect(transcriptMessageTurnId(m("sess:123-assistant-2"))).toBe("sess:123");
    expect(transcriptMessageTurnId(m("sess:123-user-3"))).toBe("sess:123");
    expect(transcriptMessageTurnId(m("history-4"))).toBeNull();
  });

  it("truncateAgentTranscriptAt 删除该下标起的消息并清提问与轮次", () => {
    let transcript = beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
      turnId: "t1",
      content: "q1",
      startedAt: 1,
    });
    transcript = projectAgentTranscriptEvent(transcript, { type: "assistant_text", text: "a1" });
    transcript = beginAgentTranscriptTurn(transcript, {
      turnId: "t2",
      content: "q2",
      startedAt: 2,
    });
    const cut = truncateAgentTranscriptAt(transcript, 2);
    expect(cut.messages.map((m) => m.id)).toEqual(["t1-user", "t1-assistant"]);
    expect(cut.pendingUserQuestion).toBeNull();
    expect(cut.turn).toBeNull();
    expect(cut.revision).toBe(transcript.revision + 1);
    expect(transcript.messages).toHaveLength(3);
  });
});
