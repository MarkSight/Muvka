import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { AiSdkClient } from "../aiSdkClient.js";
import type { LlmCallInput } from "../types.js";

type Mode = "call" | "stream";
type Options = Parameters<MockLanguageModelV4["doGenerate"]>[0];
const input = (overrides: Partial<LlmCallInput> = {}): LlmCallInput => ({
  system: "Frozen story skeleton instructions",
  messages: [{ role: "user", content: "Complete novel and story constraints" }],
  tools: [],
  model: "custom::story-model",
  purpose: "isolated_skill",
  maxOutputTokens: 131072,
  ...overrides,
});
const originalMessage =
  "This model's maximum context length is 262144 tokens. However, you requested 131072 output tokens " +
  "and your prompt contains at least 131073 input tokens, for a total of at least 262145 tokens. " +
  "Please reduce the length of the input prompt or the number of requested output tokens.";
const rejection = (message = originalMessage, statusCode = 400) =>
  new APICallError({
    message,
    url: "https://provider.example.test/chat/completions",
    requestBodyValues: {},
    statusCode,
    isRetryable: false,
  });
const usage = {
  inputTokens: { total: 131073, noCache: 131073, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const success = () => ({
  content: [{ type: "text" as const, text: "Story skeleton saved" }],
  finishReason: { unified: "stop", raw: "stop" } as const,
  usage,
  warnings: [],
});
const streamed = () => ({
  stream: new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "text" });
      controller.enqueue({ type: "text-delta", id: "text", delta: "Story skeleton saved" });
      controller.enqueue({ type: "text-end", id: "text" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      controller.close();
    },
  }),
});
function fixture(mode: Mode, fail: (options: Options, attempt: number) => void) {
  const calls: Options[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      calls.push(options);
      fail(options, calls.length);
      return success();
    },
    doStream: async (options) => {
      calls.push(options);
      fail(options, calls.length);
      return streamed();
    },
  });
  const client = new AiSdkClient(() => model);
  const deltas: string[] = [];
  return {
    calls,
    deltas,
    invoke: (request = input()) =>
      mode === "call"
        ? client.call(request)
        : client.stream(request, { onTextDelta: (s) => deltas.push(s) }),
  };
}

// 对应 docs/fixlog/2026-10-07-story-context-budget.md；provider 为 SDK 边界 mock，输入与结果转换实际执行。
describe("regression: 故事骨架输入与输出相加超出上下文（2026-10-07）", () => {
  it.each<Mode>(["call", "stream"])(
    "%s：明确容量拒绝但已无可降输出预算仍要求拆输入",
    async (mode) => {
      const error = rejection(
        "This model's maximum context length is 262144 tokens and your request has 200000 input tokens.",
      );
      const test = fixture(mode, () => {
        throw error;
      });
      await expect(test.invoke(input({ maxOutputTokens: 61120 }))).rejects.toMatchObject({
        code: "deterministic_input_error",
        cause: error,
        retry: { nextAction: "split_input" },
      });
      expect(test.calls).toHaveLength(1);
    },
  );
  // 对应 docs/fixlog/2026-10-11-skeleton-planning-context.md；拒绝必须通知骨架拆输入，不能被普通重试吞掉。
  it.each<Mode>(["call", "stream"])(
    "%s：多次容量拒绝后返回稳定拆分信号并保留原始cause",
    async (mode) => {
      const error = rejection();
      const test = fixture(mode, () => {
        throw error;
      });
      await expect(test.invoke()).rejects.toMatchObject({
        code: "deterministic_input_error",
        retry: { nextAction: "split_input" },
        cause: error,
      });
      expect(test.calls).toHaveLength(4);
    },
  );
  it.each<Mode>(["call", "stream"])(
    "%s：输入下界超出 1 token 时降低预算并保持完整请求",
    async (mode) => {
      const test = fixture(mode, (_, attempt) => {
        if (attempt === 1) throw rejection();
      });
      await expect(test.invoke()).resolves.toMatchObject({ text: "Story skeleton saved" });
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536]);
      expect(test.calls[1]?.prompt).toEqual(test.calls[0]?.prompt);
      expect(test.calls[1]?.tools).toEqual(test.calls[0]?.tools);
      if (mode === "stream") expect(test.deltas.join("")).toBe("Story skeleton saved");
    },
  );

  it.each<Mode>(["call", "stream"])("%s：精确输入计数使用窗口剩余预算", async (mode) => {
    const test = fixture(mode, (_, attempt) => {
      if (attempt === 1)
        throw rejection(
          "This model's maximum context length is 262144 tokens. However, you requested 331072 tokens (200000 in the messages, 131072 in the completion).",
        );
    });
    await test.invoke();
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 61120]);
  });

  it.each<Mode>(["call", "stream"])("%s：连续下界拒绝继续严格降档且最终成功", async (mode) => {
    const test = fixture(mode, (options) => {
      const output = options.maxOutputTokens ?? 131072;
      if (output > 32768)
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output} output tokens and your prompt contains at least ${262144 - output + 1} input tokens.`,
        );
    });
    await test.invoke();
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536, 32768]);
  });

  it.each<Mode>(["call", "stream"])(
    "%s：上下文恢复最多三次后要求拆分并保留原错误",
    async (mode) => {
      const error = rejection();
      const test = fixture(mode, () => {
        throw error;
      });
      await expect(test.invoke()).rejects.toMatchObject({
        code: "deterministic_input_error",
        cause: error,
        retry: { nextAction: "split_input" },
      });
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536, 32768, 16384]);
    },
  );

  it.each<Mode>(["call", "stream"])("%s：输入本身占满窗口时明确要求拆小输入", async (mode) => {
    const test = fixture(mode, () => {
      throw rejection(
        "This model's maximum context length is 262144 tokens and your request has 262144 input tokens.",
      );
    });
    await expect(test.invoke()).rejects.toMatchObject({
      code: "deterministic_input_error",
      retry: { retry: false, nextAction: "split_input" },
    });
    expect(test.calls).toHaveLength(1);
  });

  it("缺省请求上限时使用 provider 报告的请求输出，兼容 Qwen 省略上限", async () => {
    const test = fixture("call", (_, attempt) => {
      if (attempt === 1) throw rejection();
    });
    await test.invoke(input({ model: "local::Qwen3.8-27B", maxOutputTokens: 262144 }));
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([undefined, 65536]);
  });

  it.each([
    "unrelated provider error",
    "This model's maximum context length is 262144 tokens. prompt count unknown",
    "This model's maximum context length is 0 tokens and your request has 131073 input tokens.",
    "This model's maximum context length is 9007199254740992 tokens and your request has 131073 input tokens.",
    "This model's maximum context length is 262144 tokens and your request has -1 input tokens.",
  ])("未知文案或无效计数不触发恢复：%s", async (message) => {
    const error = rejection(message);
    const test = fixture("call", () => {
      throw error;
    });
    await expect(test.invoke()).rejects.toBe(error);
    expect(test.calls).toHaveLength(1);
  });

  it("不是明确的 HTTP 400 拒绝时不重放", async () => {
    const error = rejection(originalMessage, 500);
    const test = fixture("call", () => {
      throw error;
    });
    await expect(test.invoke()).rejects.toBe(error);
    expect(test.calls).toHaveLength(1);
  });

  it.each<Mode>(["call", "stream"])("%s：拒绝后取消不再请求", async (mode) => {
    const controller = new AbortController();
    const test = fixture(mode, () => {
      controller.abort();
      throw rejection();
    });
    await expect(test.invoke(input({ abortSignal: controller.signal }))).rejects.toThrow();
    expect(test.calls).toHaveLength(1);
  });

  it.each<Mode>(["call", "stream"])(
    "%s：工具协议回退和余额降档保持此前的上下文预算",
    async (mode) => {
      const test = fixture(mode, (_, attempt) => {
        if (attempt === 1) throw rejection();
        if (attempt === 2) throw rejection("tool_choice=auto requires --tool-call-parser");
        if (attempt === 3) throw rejection("can only afford 32768 tokens", 402);
      });
      await test.invoke(
        input({
          tools: [{ name: "save_skeleton", description: "Save", parameters: { type: "object" } }],
        }),
      );
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536, 65536, 32768]);
      expect(test.calls[2]?.prompt).toEqual(test.calls[3]?.prompt);
      expect(test.calls[2]?.tools).toBeUndefined();
    },
  );

  it("stream：尚未产出时 error 分片也能恢复", async () => {
    let attempts = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        attempts += 1;
        if (attempts > 1) return streamed();
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "error", error: rejection() });
              controller.close();
            },
          }),
        };
      },
    });
    const client = new AiSdkClient(() => model);
    await expect(client.stream(input(), {})).resolves.toMatchObject({
      text: "Story skeleton saved",
    });
    expect(attempts).toBe(2);
  });

  it.each(["text", "reasoning", "tool"])("stream：已有 %s 增量时禁止重放", async (kind) => {
    let attempts = 0;
    const deltas: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async () => {
        attempts += 1;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              if (kind === "tool") {
                controller.enqueue({
                  type: "tool-input-start",
                  id: "tool",
                  toolName: "save_skeleton",
                });
                controller.enqueue({ type: "tool-input-delta", id: "tool", delta: "{" });
              } else {
                controller.enqueue({ type: `${kind}-start`, id: "part" });
                controller.enqueue({ type: `${kind}-delta`, id: "part", delta: "partial" });
              }
              controller.enqueue({ type: "error", error: rejection() });
              controller.close();
            },
          }),
        };
      },
    });
    const client = new AiSdkClient(() => model);
    await expect(
      client.stream(
        input({
          tools: [{ name: "save_skeleton", description: "Save", parameters: { type: "object" } }],
        }),
        { onTextDelta: (s) => deltas.push(s), onReasoningDelta: (s) => deltas.push(s) },
      ),
    ).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(deltas.length).toBeLessThanOrEqual(1);
  });

  it.each<Mode>(["call", "stream"])("%s：正常长输出请求保持原预算", async (mode) => {
    const test = fixture(mode, () => {});
    await test.invoke();
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072]);
  });
});
