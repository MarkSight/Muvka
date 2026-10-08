import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { AiSdkClient } from "../aiSdkClient.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

// 对应 docs/fixlog/2026-10-07-story-stream-idle.md；真实 SDK 消费流，厂商传输由 mock 代替。
describe("regression: 故事骨架工具协议流被误判为空闲（2026-10-07）", () => {
  it("DSML 过滤期间每个原始文本分片仍通知活动且不泄漏协议", async () => {
    const chunks = [
      '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state">',
      '<｜｜DSML｜｜parameter name="kind" string="true">script_workspace</｜｜DSML｜｜parameter>',
      '<｜｜DSML｜｜parameter name="data" string="false">{"kind":"skeleton","content":"骨架正文"}</｜｜DSML｜｜parameter>',
      "</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>",
    ];
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            for (const delta of chunks) controller.enqueue({ type: "text-delta", id: "t", delta });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage,
            });
            controller.close();
          },
        }),
      }),
    });
    const activity = vi.fn();
    const visible = vi.fn();
    const toolStart = vi.fn();
    const toolDelta = vi.fn();
    const response = await new AiSdkClient(() => model).stream(
      {
        system: "Save the skeleton",
        messages: [{ role: "user", content: "生成故事骨架" }],
        model: "lmstudio::Qwen3.8-27B-FP8",
        tools: [
          { name: "write_project_state", description: "save", parameters: { type: "object" } },
        ],
        purpose: "isolated_skill",
      },
      {
        onActivity: activity,
        onTextDelta: visible,
        onToolInputStart: toolStart,
        onToolInputDelta: toolDelta,
      },
    );
    expect(activity).toHaveBeenCalledTimes(chunks.length);
    expect(visible.mock.calls.flat().join("")).toBe("");
    expect(response.text).toBe("");
    expect(toolStart).toHaveBeenCalledWith({ id: "preview-dsml-0", name: "write_project_state" });
    expect(JSON.parse(toolDelta.mock.calls.map(([event]) => event.delta).join(""))).toEqual({
      data: { kind: "skeleton", content: "骨架正文" },
    });
    expect(response.toolCalls).toEqual([
      expect.objectContaining({
        name: "write_project_state",
        arguments: { kind: "script_workspace", data: { kind: "skeleton", content: "骨架正文" } },
      }),
    ]);
  });

  it.each([false, true])("原生工具参数实时透传，观察者异常=%s 不影响工具完成", async (throws) => {
    const chunks = [
      '{"kind":"script_workspace","data":{"kind":"skeleton","content":"实时',
      "正文\\n",
      '完整尾段"}}',
    ];
    let input = "";
    const start = vi.fn();
    const visible = vi.fn();
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({
              type: "tool-input-start",
              id: "w",
              toolName: "write_project_state",
            });
            for (const delta of chunks)
              controller.enqueue({ type: "tool-input-delta", id: "w", delta });
            controller.enqueue({ type: "tool-input-end", id: "w" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "w",
              toolName: "write_project_state",
              input: chunks.join(""),
            });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage,
            });
            controller.close();
          },
        }),
      }),
    });
    const response = await new AiSdkClient(() => model).stream(
      {
        system: "sys",
        messages: [{ role: "user", content: "save" }],
        tools: [
          { name: "write_project_state", description: "save", parameters: { type: "object" } },
        ],
      },
      {
        onTextDelta: visible,
        onToolInputStart: start,
        onToolInputDelta: (event) => {
          input += event.delta;
          if (throws) throw new Error("preview failed");
        },
      },
    );
    expect(start).toHaveBeenCalledWith({ id: "w", name: "write_project_state" });
    expect(input).toBe(chunks.join(""));
    expect(visible).not.toHaveBeenCalled();
    expect(response.toolCalls[0]?.arguments).toMatchObject({
      data: { content: "实时正文\n完整尾段" },
    });
  });

  it("生命周期首产出前不通知活动，普通文本与推理各通知一次", async () => {
    const activity = vi.fn();
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "reasoning-start", id: "r" });
            controller.enqueue({ type: "reasoning-delta", id: "r", delta: "private" });
            controller.enqueue({ type: "reasoning-end", id: "r" });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "done" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage,
            });
            controller.close();
          },
        }),
      }),
    });
    await new AiSdkClient(() => model).stream(
      {
        system: "sys",
        messages: [{ role: "user", content: "go" }],
        tools: [],
        onLifecycleEvent: (event) => {
          if (event.kind === "call_start" || event.kind === "step_start")
            expect(activity).not.toHaveBeenCalled();
        },
      },
      { onActivity: activity },
    );
    expect(activity).toHaveBeenCalledTimes(2);
  });
});
