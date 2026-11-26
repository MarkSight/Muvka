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
  // fixture 让每次报告都用当次的请求输出（真实行为），于是第二份报告相加正好等于窗口加一，
  // 被判为窗口派生后立即止损——这比烧完三次恢复额度再报错更早给出可行动原因。
  it.each<Mode>(["call", "stream"])(
    "%s：多次容量拒绝后返回稳定拆分信号并保留原始cause",
    async (mode) => {
      const first = rejection(
        "This model's maximum context length is 262144 tokens. However, you requested 331072 tokens (200000 in the messages, 131072 in the completion).",
      );
      const test = fixture(mode, (options) => {
        const output = options.maxOutputTokens ?? 131072;
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output + 200000} tokens ` +
            `(200000 in the messages, ${output} in the completion).`,
        );
      });
      const failure = (await test.invoke().catch((thrown: unknown) => thrown)) as {
        cause?: unknown;
        code?: string;
        retry?: unknown;
      };
      expect(failure).toMatchObject({
        code: "deterministic_input_error",
        retry: { nextAction: "split_input" },
      });
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 61120]);
      expect((failure as { cause?: unknown }).cause).not.toBe(first);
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

  // 真实输入不会随降档变化：provider 每次都报同一个常量下界时，降档必须继续走到能放下为止。
  // fixture 让报告输出跟随实际请求值——旧 fixture 把它写成窗口公式 `262144 − 输出`，
  // 那是「报告值由窗口算出」的实现，会让判据把它误认成派生值。
  it.each<Mode>(["call", "stream"])("%s：连续下界拒绝继续严格降档且最终成功", async (mode) => {
    const test = fixture(mode, (options) => {
      const output = options.maxOutputTokens ?? 131072;
      if (output > 32768)
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output} output tokens ` +
            `and your prompt contains at least 200000 input tokens, for a total of at least ${output + 200000} tokens.`,
        );
    });
    await test.invoke();
    // 下界形态额外最多取当前输出的一半，所以阶梯是 131072 → 61120 之后逐档减半；最后一次请求放下即成功。
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 61120, 30560]);
  });

  it.each<Mode>(["call", "stream"])(
    "%s：上下文恢复最多三次后要求拆分并保留原错误",
    async (mode) => {
      const test = fixture(mode, (options) => {
        const output = options.maxOutputTokens ?? 131072;
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output + 200000} tokens ` +
            `(200000 in the messages, ${output} in the completion).`,
        );
      });
      await expect(test.invoke()).rejects.toMatchObject({
        code: "deterministic_input_error",
        retry: { nextAction: "split_input" },
      });
      // 窗口派生的报告在第二次就止损，所以这里不会走到第三次降档。
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 61120]);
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

  // 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md；2026-10-11 线上日志的真实形态：
  // 报告的输入计数随请求输出**变小**（245761 → 229377 → 196609 = 262144 − 输出 + 1），
  // 同一次请求的输入没有变化，所以这个数字由窗口派生，真实输入不可知，降档只会重复被拒。
  it.each<Mode>(["call", "stream"])(
    "%s：报告输入随降档变小且落在窗口公式上时立即失败且不再重放",
    async (mode) => {
      const derived = (output: number) =>
        rejection(
          [
            `This model's maximum context length is 262144 tokens. However, you requested ${output} output tokens`,
            `and your prompt contains at least ${262144 - output + 1} input tokens, for a total of at least 262145 tokens.`,
            "Please reduce the length of the input prompt or the number of requested output tokens.",
            `(parameter=input_tokens, value=${262144 - output + 1})`,
          ].join(" "),
        );
      const error = derived(131072);
      const test = fixture(mode, (options) => {
        throw derived(options.maxOutputTokens ?? 131072);
      });
      const failure = (await test.invoke().catch((thrown: unknown) => thrown)) as {
        code?: string;
        message?: string;
        retry?: unknown;
        cause?: unknown;
      };
      expect(failure).toMatchObject({
        code: "deterministic_input_error",
        retry: { retry: false, maxRetries: 0, nextAction: "split_input" },
      });
      expect(failure.message).toContain("262144");
      expect(failure.message).toContain("196609");
      expect(failure.message).toContain("1/3");
      expect(failure.message).toContain("smaller per-call output limit");
      expect(failure.message).not.toContain("Split the input before retrying");
      // 第一次降档后报告值变小即判定，不再把三次恢复额度烧完。
      expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536]);
      expect(failure.cause).not.toBe(error);
    },
  );

  it.each<Mode>(["call", "stream"])(
    "%s：请求未带输出上限时窗口派生的下界同样立即失败",
    async (mode) => {
      const test = fixture(mode, (options) => {
        const output = options.maxOutputTokens ?? 131072;
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output} tokens ` +
            `(${262144 - output + 1} in the messages, ${output} in the completion).`,
        );
      });
      await expect(
        test.invoke(input({ model: "local::Qwen3.8-27B", maxOutputTokens: undefined })),
      ).rejects.toMatchObject({
        code: "deterministic_input_error",
        retry: { retry: false, nextAction: "split_input" },
      });
      // 判据在读到的第一份报告上就可能成立，无论如何必须止损，不能把恢复额度烧完再报错。
      expect(test.calls.length).toBeLessThanOrEqual(2);
    },
  );

  it("报告输入不超过窗口的真下界仍按有限降档恢复", async () => {
    const test = fixture("call", (options) => {
      const output = options.maxOutputTokens ?? 131072;
      if (output > 32768)
        throw rejection(
          `This model's maximum context length is 262144 tokens. However, you requested ${output} output tokens ` +
            `and your prompt contains at least ${262144 - output} input tokens, for a total of at least 262144 tokens.`,
        );
    });
    await test.invoke();
    expect(test.calls.map((c) => c.maxOutputTokens)).toEqual([131072, 65536, 32768]);
  });
  // 2026-11 线上真实形态：网关只回一句「Input is too long」，不报窗口也不报输入计数。
  // 旧逻辑认不出来，落成不可重试的 provider_error；现在必须落成容量失败，且不重放。
  it.each<Mode>(["call", "stream"])("%s：不报数字的容量拒绝直接落成容量失败", async (mode) => {
    const gatewayMessage =
      "[code=context_length_exceeded] Input is too long: the request exceeds the model's token context limit. Compact the conversation and retry. If compaction also exceeds the limit, shorten the history or start a new session.";
    const test = fixture(mode, () => {
      throw rejection(gatewayMessage);
    });
    const failure = (await test.invoke().catch((thrown: unknown) => thrown)) as {
      code?: string;
      message?: string;
      retry?: unknown;
      cause?: unknown;
    };
    expect(failure).toMatchObject({
      code: "deterministic_input_error",
      retry: { retry: false, maxRetries: 0, nextAction: "split_input" },
    });
    expect(failure.message).toContain("reported no window or input count");
    expect(failure.message).toContain("smaller per-call output limit");
    // 降档与重试都不改变输入，一次就止损。
    expect(test.calls).toHaveLength(1);
    expect(failure.cause).toBeInstanceOf(APICallError);
  });
});
