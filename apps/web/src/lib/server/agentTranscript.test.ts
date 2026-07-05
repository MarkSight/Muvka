import type { SessionEvent } from "@markartland/agent";
import { describe, expect, it } from "vitest";
import {
  beginAgentTranscriptTurn,
  finishAgentTranscriptTurn,
  normalizeAgentTranscript,
  projectAgentTranscriptEvent,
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
        expiresAt: "2026-07-05T10:00:00.000Z",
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
          expiresAt: "2026-07-05T10:00:00.000Z",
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
