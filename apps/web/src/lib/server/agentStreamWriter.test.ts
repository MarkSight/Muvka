import type { SessionEvent } from "@muvka/agent";
import { uiMessageChunkSchema } from "ai";
import { describe, expect, it } from "vitest";
import {
  closeOpenStreamBlocks,
  createAgentStreamWriterState,
  truncateAgentResult,
  writeAgentStreamEvent,
} from "./agentStreamWriter";

function captureWriter() {
  const chunks: unknown[] = [];
  return {
    chunks,
    writer: {
      write(chunk: unknown) {
        chunks.push(chunk);
      },
    },
  };
}

const approvalEvent: SessionEvent = {
  type: "approval",
  approval: {
    requestId: "req-1",
    status: "requested",
    projectId: "project-1",
    sessionId: "session-1",
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "write_project_state",
    expiresAt: 1783245600000,
  },
};

describe("agent stream writer approval events", () => {
  it("streams approval events as typed data parts", () => {
    const { writer, chunks } = captureWriter();

    writeAgentStreamEvent(writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });

    expect(chunks).toEqual([
      {
        type: "data-approval",
        transient: false,
        data: {
          type: "approval",
          requestId: "req-1",
          status: "requested",
          projectId: "project-1",
          sessionId: "session-1",
          turnId: "turn-1",
          toolCallId: "call-1",
          toolName: "write_project_state",
          expiresAt: 1783245600000,
        },
      },
    ]);
  });

  it("uses the same writer path for live post and resume replay", () => {
    const post = captureWriter();
    const resume = captureWriter();

    writeAgentStreamEvent(post.writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });
    writeAgentStreamEvent(resume.writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });

    expect(resume.chunks).toEqual(post.chunks);
  });
});

describe("agent stream writer stream chunk contract", () => {
  it("assistant_delta emits text-start + text-delta (stream chunk 契约)", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(writer as never, { type: "assistant_delta", text: "hello" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    expect(chunks).toEqual([
      { type: "text-start", id: "txt-0" },
      { type: "text-delta", id: "txt-0", delta: "hello" },
    ]);
    expect(state.openTextId).toBe("txt-0");
  });

  it("reasoning_delta emits reasoning-start + reasoning-delta and closes open text block", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(writer as never, { type: "assistant_delta", text: "visible" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });
    writeAgentStreamEvent(writer as never, { type: "reasoning_delta", text: "thinking" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    expect(chunks).toEqual([
      { type: "text-start", id: "txt-0" },
      { type: "text-delta", id: "txt-0", delta: "visible" },
      { type: "text-end", id: "txt-0" },
      { type: "reasoning-start", id: "rsn-1" },
      { type: "reasoning-delta", id: "rsn-1", delta: "thinking" },
    ]);
  });

  it("tool_call emits tool-input-available dynamic chunk and closes open blocks", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "tool_call",
        call: { id: "call_1", name: "read_project_state", arguments: { kind: "assets" } },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "call_1",
        toolName: "read_project_state",
        input: { kind: "assets" },
        dynamic: true,
      },
    ]);
    expect(state.callNames.get("call_1")).toBe("read_project_state");
  });

  it("tool_result emits tool-output-available chunk", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();
    state.callNames.set("call_1", "read_project_state");

    writeAgentStreamEvent(
      writer as never,
      { type: "tool_result", callId: "call_1", result: { ok: true } },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "call_1",
        output: { ok: true },
        dynamic: true,
      },
    ]);
  });

  it("tool_result for SYNC_TOOLS emits data-sync chunk with project changes", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();
    state.callNames.set("call_1", "write_project_state");

    writeAgentStreamEvent(
      writer as never,
      { type: "tool_result", callId: "call_1", result: { ok: true } },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    // write_project_state 在 SYNC_TOOLS 中，应发 data-sync
    const syncChunk = chunks.find((c) => (c as { type: string }).type === "data-sync");
    expect(syncChunk).toBeDefined();
  });

  it("usage event accumulates token totals without emitting a chunk", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "usage",
        usage: { promptTokens: 10, completionTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([]);
    expect(state.totals).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
    });
  });

  it("multiple usage events accumulate into totals (stream chunk 累加契约)", () => {
    const { writer } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      { type: "usage", usage: { promptTokens: 10, completionTokens: 5 } },
      state,
      { projectId: "p1", sessionId: "s1" },
    );
    writeAgentStreamEvent(
      writer as never,
      { type: "usage", usage: { promptTokens: 20, completionTokens: 7, cacheReadTokens: 3 } },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(state.totals).toEqual({
      promptTokens: 30,
      completionTokens: 12,
      cacheReadTokens: 3,
      cacheWriteTokens: 0,
    });
  });

  it("user_question event emits data-user_question chunk", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "user_question",
        question: {
          id: "q1",
          question: "Which style?",
          choices: [{ label: "A", value: "a" }],
        },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([
      {
        type: "data-user_question",
        transient: true,
        data: {
          question: {
            id: "q1",
            question: "Which style?",
            choices: [{ label: "A", value: "a" }],
          },
        },
      },
    ]);
  });

  it("state_changed event emits data-sync chunk with changes", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "state_changed",
        changes: [{ domain: "assets", projectId: "p1", objectId: "ast_1" }],
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([
      {
        type: "data-sync",
        transient: true,
        data: { changes: [{ domain: "assets", projectId: "p1", objectId: "ast_1" }] },
      },
    ]);
  });

  it("turn_started emits data-sync with agent_history change", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(writer as never, { type: "turn_started" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    expect(chunks).toEqual([
      {
        type: "data-sync",
        transient: true,
        data: {
          changes: [{ domain: "agent_history", projectId: "p1", objectId: "s1" }],
        },
      },
    ]);
  });

  it("closeOpenStreamBlocks closes open text and reasoning blocks", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    // 先打开 text 和 reasoning block
    writeAgentStreamEvent(writer as never, { type: "assistant_delta", text: "a" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });
    writeAgentStreamEvent(writer as never, { type: "reasoning_delta", text: "b" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    chunks.length = 0;
    closeOpenStreamBlocks(writer as never, state);

    expect(chunks).toEqual([{ type: "reasoning-end", id: "rsn-1" }]);
    expect(state.openTextId).toBeNull();
    expect(state.openReasoningId).toBeNull();
  });

  it("assistant_text is suppressed when assistant_delta already streamed (避免重复)", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(writer as never, { type: "assistant_delta", text: "streamed" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });
    const streamedCount = chunks.length;
    writeAgentStreamEvent(writer as never, { type: "assistant_text", text: "streamed" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    // assistant_text 在 sawAssistantDelta=true 时不发 chunk
    expect(chunks.length).toBe(streamedCount);
  });

  it("assistant_text emits when no delta was streamed (非流式回退)", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(writer as never, { type: "assistant_text", text: "final" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    expect(chunks).toEqual([
      { type: "text-start", id: "txt-0" },
      { type: "text-delta", id: "txt-0", delta: "final" },
    ]);
  });

  it("skill_started event emits no chunks (no-op)", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      { type: "skill_started", skillName: "story-skeleton" },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([]);
  });
});

describe("agent stream writer POST/GET same-event contract", () => {
  const fullEventSequence: SessionEvent[] = [
    { type: "turn_started" },
    { type: "skill_started", skillName: "story-skeleton" },
    { type: "assistant_delta", text: "Hello" },
    { type: "reasoning_delta", text: "thinking" },
    { type: "assistant_delta", text: " world" },
    {
      type: "tool_call",
      call: { id: "call_1", name: "read_project_state", arguments: { kind: "assets" } },
    },
    { type: "tool_result", callId: "call_1", result: { ok: true, count: 3 } },
    {
      type: "usage",
      usage: { promptTokens: 10, completionTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 },
    },
    {
      type: "state_changed",
      changes: [{ domain: "assets", projectId: "p1", objectId: "ast_1" }],
    },
    {
      type: "user_question",
      question: {
        id: "q1",
        question: "Which style?",
        choices: [{ label: "A", value: "a" }],
      },
    },
    {
      type: "approval",
      approval: {
        requestId: "req-1",
        status: "requested",
        projectId: "p1",
        sessionId: "s1",
        turnId: "turn-1",
        toolCallId: "call-1",
        toolName: "write_project_state",
        expiresAt: 1783245600000,
      },
    },
    { type: "assistant_text", text: "final text" },
    { type: "compressed", chunkPath: "chunk-1.jsonl", topics: "topic-a" },
    { type: "prewarmed" },
  ];

  it("replays identical chunk sequence for live post and resume replay", () => {
    const post = captureWriter();
    const resume = captureWriter();
    const postState = createAgentStreamWriterState();
    const resumeState = createAgentStreamWriterState();
    const meta = { projectId: "p1", sessionId: "s1" };

    for (const event of fullEventSequence) {
      writeAgentStreamEvent(post.writer as never, event, postState, meta);
    }
    for (const event of fullEventSequence) {
      writeAgentStreamEvent(resume.writer as never, event, resumeState, meta);
    }

    expect(resume.chunks).toEqual(post.chunks);
    expect(resumeState.totals).toEqual(postState.totals);
    expect(resumeState.callNames).toEqual(postState.callNames);
  });

  it("tool_result with error object emits SDK error chunk and data-tool_error chunk (B2)", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();
    state.callNames.set("call_err", "read_project_state");

    writeAgentStreamEvent(
      writer as never,
      {
        type: "tool_result",
        callId: "call_err",
        result: { error: { code: "not_found", message: "asset missing" } },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([
      {
        type: "tool-output-error",
        toolCallId: "call_err",
        errorText: "asset missing",
        dynamic: true,
      },
      {
        type: "data-tool_error",
        transient: true,
        data: { toolCallId: "call_err", code: "not_found" },
      },
    ]);
  });

  it("A2: tool_result with durationMs emits data-tool_timing chunk", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();
    state.callNames.set("call_timed", "read_project_state");

    writeAgentStreamEvent(
      writer as never,
      { type: "tool_result", callId: "call_timed", result: "ok", durationMs: 347 },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    const timingChunk = chunks.find((c) => (c as { type: string }).type === "data-tool_timing");
    expect(timingChunk).toEqual({
      type: "data-tool_timing",
      transient: true,
      data: { toolCallId: "call_timed", durationMs: 347 },
    });
  });

  it("A1: usage event with performance accumulates into state.performance", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "usage",
        usage: { promptTokens: 10, completionTokens: 5 },
        performance: { stepDurationMs: 320, toolDurationMs: 80, timeToFirstOutputMs: 180 },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(chunks).toEqual([]);
    expect(state.performance).toEqual({
      stepDurationMs: 320,
      toolDurationMs: 80,
      timeToFirstOutputMs: 180,
    });
  });

  it("A1: multiple usage events accumulate performance and keep first TTFO", () => {
    const { writer } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      {
        type: "usage",
        usage: { promptTokens: 10, completionTokens: 5 },
        performance: { stepDurationMs: 300, toolDurationMs: 50, timeToFirstOutputMs: 200 },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );
    writeAgentStreamEvent(
      writer as never,
      {
        type: "usage",
        usage: { promptTokens: 20, completionTokens: 7 },
        performance: { stepDurationMs: 400, toolDurationMs: 70, timeToFirstOutputMs: 150 },
      },
      state,
      { projectId: "p1", sessionId: "s1" },
    );

    expect(state.performance).toEqual({
      stepDurationMs: 700,
      toolDurationMs: 120,
      timeToFirstOutputMs: 200,
    });
  });

  it("truncateAgentResult truncates output longer than 2000 characters", () => {
    const longText = "x".repeat(2500);
    const truncated = truncateAgentResult(longText);

    expect(typeof truncated).toBe("string");
    expect((truncated as string).length).toBeLessThanOrEqual(2020);
    expect(truncated as string).toMatch(/… \(truncated\)$/);
    expect((truncated as string).startsWith("x".repeat(2000))).toBe(true);
  });

  it("truncateAgentResult preserves short output unchanged", () => {
    expect(truncateAgentResult("short")).toBe("short");
    expect(truncateAgentResult({ ok: true })).toEqual({ ok: true });
  });

  it("compressed and prewarmed events emit no chunks", () => {
    const { writer, chunks } = captureWriter();
    const state = createAgentStreamWriterState();

    writeAgentStreamEvent(
      writer as never,
      { type: "compressed", chunkPath: "chunk-1.jsonl", topics: "topic-a" },
      state,
      { projectId: "p1", sessionId: "s1" },
    );
    writeAgentStreamEvent(writer as never, { type: "prewarmed" }, state, {
      projectId: "p1",
      sessionId: "s1",
    });

    expect(chunks).toEqual([]);
  });
});

// 回归来源：docs/fixlog/2026-10-20-分镜自检反馈与工具错误协议.md；失败反馈必须可被 SDK 消费。
describe("分镜生成修订反馈的 SDK 流式契约", () => {
  it.each([
    { error: "invalid_input", message: "Revise rows[0]", repairHints: ["Split dialogue"] },
    { error: { code: "invalid_input", message: "Revise rows[0]" } },
  ])("regression: 工具失败导致智能体格式报错（2026-10-20）", async (result) => {
    const live = captureWriter();
    const replay = captureWriter();
    for (const capture of [live, replay]) {
      writeAgentStreamEvent(
        capture.writer as never,
        { type: "tool_result", callId: "review", result },
        createAgentStreamWriterState(),
        { projectId: "p1", sessionId: "s1" },
      );
    }
    expect(live.chunks).toEqual(replay.chunks);
    const schema = uiMessageChunkSchema();
    if (!schema.validate) throw new Error("SDK schema has no validator");
    for (const chunk of live.chunks) expect((await schema.validate(chunk)).success).toBe(true);
    expect(live.chunks[0]).toMatchObject({
      type: "tool-output-error",
      toolCallId: "review",
      errorText: expect.stringContaining("Revise rows[0]"),
    });
  });
});

describe("agent stream writer steering events", () => {
  it("writes steer_injected as a non-transient data-agent_steer block and ignores compression_started", () => {
    const { chunks, writer } = captureWriter();
    const state = createAgentStreamWriterState();
    const meta = { projectId: "project-1", sessionId: "session-1" };

    writeAgentStreamEvent(
      writer as never,
      { type: "steer_injected", items: [{ id: "aqi_1", text: "use red" }] },
      state,
      meta,
    );
    writeAgentStreamEvent(writer as never, { type: "compression_started" }, state, meta);

    expect(chunks).toEqual([
      { type: "data-agent_steer", data: { items: [{ id: "aqi_1", text: "use red" }] } },
    ]);
  });
});
