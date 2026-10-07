import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APICallError, NoSuchToolError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import {
  AiSdkClient,
  affordableOutputTokensFromError,
  createInlineReasoningDeltaFilter,
  createLlmLifecycleEmitter,
  createTextProtocolDeltaFilter,
  extractCacheUsageFromMetadata,
  filePartsForMessage,
  isRecoverableSdkError,
  normalizeFinishReason,
  normalizeSdkErrorCode,
  normalizeTextProtocolToolCalls,
  normalizeToolCallArguments,
  qwenCompatibilityOptions,
  recoverableToolNameFromError,
  sanitizeLifecycleEvent,
  selectCompleteStreamText,
  skillEffortOptions,
  stripInlineReasoningBlocks,
  toModelMessages,
  toToolResultOutput,
  withVisibleAnswerGuard,
} from "../aiSdkClient.js";
import { applyCacheMarkers } from "../cacheMarkers.js";
import type { AgentMessage, LlmCallInput } from "../types.js";

const baseLifecycleInput = (overrides: Partial<LlmCallInput> = {}): LlmCallInput => ({
  system: "system",
  messages: [{ role: "user", content: "write a concise answer" }],
  tools: [{ name: "read_project_state", description: "read", parameters: { type: "object" } }],
  purpose: "agent_turn",
  model: "provider::model",
  ...overrides,
});

describe("Qwen OpenAI-compatible compatibility", () => {
  it("uses textual DSML tools, disables thinking, and preserves provider options", () => {
    const options = qwenCompatibilityOptions(
      baseLifecycleInput({
        model: "openai-compatible::Qwen3.8-27B-FP8",
        system: "Produce the next project artifact.",
        providerOptions: {
          openaiCompatible: { temperature: 0.2 },
          customProvider: { trace: "keep" },
        },
      }),
    );

    expect(options.toolChoice).toBe("none");
    expect(options.instructions).toContain("Qwen compatibility contract");
    expect(options.instructions).toContain('"name":"read_project_state"');
    expect(options.providerOptions).toEqual({
      openaiCompatible: {
        temperature: 0.2,
        chat_template_kwargs: { enable_thinking: false },
      },
      customProvider: { trace: "keep" },
    });
  });

  it("also sets the no-thinking option under the camel-cased provider key", () => {
    const options = qwenCompatibilityOptions(
      baseLifecycleInput({ model: "qwen-studio::Qwen3.8-27B-FP8", tools: [] }),
    );

    expect(options.providerOptions).toEqual({
      openaiCompatible: { chat_template_kwargs: { enable_thinking: false } },
      qwenStudio: { chat_template_kwargs: { enable_thinking: false } },
    });
  });

  it("only adds the no-thinking provider option for Qwen calls without tools", () => {
    const options = qwenCompatibilityOptions(
      baseLifecycleInput({ model: "Qwen3.8-27B-FP8", tools: [], maxOutputTokens: 262144 }),
    );

    expect(options.toolChoice).toBeUndefined();
    expect(options.maxOutputTokens).toBeUndefined();
    expect(options.instructions).not.toContain("Available tools:");
    expect(options.providerOptions).toEqual({
      openaiCompatible: { chat_template_kwargs: { enable_thinking: false } },
    });
  });

  it("does not alter non-Qwen provider behavior", () => {
    const options = qwenCompatibilityOptions(baseLifecycleInput({ model: "provider::model" }));

    expect(options).toEqual({
      instructions: expect.stringContaining("Visible output contract"),
    });
  });

  it("allows native Qwen tool choice when the runtime advertises parser support", () => {
    vi.stubEnv("MARKARTLAND_QWEN_NATIVE_TOOLS", "true");
    try {
      const options = qwenCompatibilityOptions(baseLifecycleInput({ model: "Qwen3.8-27B-FP8" }));

      expect(options.toolChoice).toBeUndefined();
      expect(options.instructions).not.toContain("Qwen compatibility contract");
      expect(options.providerOptions?.openaiCompatible).toMatchObject({
        parallel_tool_calls: false,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("lifecycle audit summaries", () => {
  it("emits redacted call and tool lifecycle summaries", () => {
    const events: ReturnType<typeof sanitizeLifecycleEvent>[] = [];
    const emitter = createLlmLifecycleEmitter(
      baseLifecycleInput({ onLifecycleEvent: (event) => events.push(event) }),
    );

    emitter.emit({ kind: "call_start", status: "started" });
    emitter.emitToolSummary({ id: "tool_1", name: "read_project_state" });
    emitter.emit({
      kind: "call_end",
      status: "completed",
      finishReason: "tool_call",
      usage: { promptTokens: 12, completionTokens: 4, cacheReadTokens: 2 },
    });

    expect(events.map((event) => event?.kind)).toEqual([
      "call_start",
      "tool_start",
      "tool_end",
      "call_end",
    ]);
    expect(events[0]).toMatchObject({
      status: "started",
      purpose: "agent_turn",
      model: "provider::model",
      inputToolNames: ["read_project_state"],
    });
    expect(events[2]).toMatchObject({
      toolCallId: "tool_1",
      toolName: "read_project_state",
      performance: { toolDurationMs: expect.any(Number) },
    });
    expect(events[3]).toMatchObject({
      finishReason: "tool_call",
      usage: { promptTokens: 12, completionTokens: 4, cacheReadTokens: 2 },
    });
    expect(JSON.stringify(events)).not.toContain("write a concise answer");
  });

  it("drops raw lifecycle payload fields", () => {
    const sanitized = sanitizeLifecycleEvent({
      kind: "call_end",
      status: "completed",
      callId: "call_1",
      timestampMs: 10,
      inputMessages: [{ role: "user", content: "secret prompt" }],
      outputText: "secret output",
      reasoning: "hidden reasoning",
      toolArguments: { apiKey: "secret-key" },
      usage: { promptTokens: 1, completionTokens: 2 },
    });

    expect(sanitized).toMatchObject({
      kind: "call_end",
      status: "completed",
      callId: "call_1",
      usage: { promptTokens: 1, completionTokens: 2 },
    });
    expect(JSON.stringify(sanitized)).not.toContain("secret");
    expect(sanitized).not.toHaveProperty("inputMessages");
    expect(sanitized).not.toHaveProperty("outputText");
  });

  it("swallows lifecycle observer errors", () => {
    const emitter = createLlmLifecycleEmitter(
      baseLifecycleInput({
        onLifecycleEvent: () => {
          throw new Error("audit sink failed");
        },
      }),
    );

    expect(() => emitter.emit({ kind: "call_start", status: "started" })).not.toThrow();
    expect(() =>
      emitter.emitToolSummary({ id: "tool_1", name: "read_project_state" }),
    ).not.toThrow();
    expect(() =>
      emitter.emitError(Object.assign(new Error("provider failed"), { code: "provider_error" })),
    ).not.toThrow();
  });

  it("receives real AI SDK 7 start/step/finish callbacks without exposing payload bodies", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: "done" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      },
    });
    const events: NonNullable<ReturnType<typeof sanitizeLifecycleEvent>>[] = [];
    const client = new AiSdkClient(() => model);

    await expect(
      client.call(
        baseLifecycleInput({
          messages: [{ role: "user", content: "private prompt" }],
          onLifecycleEvent: (event) => events.push(event),
        }),
      ),
    ).resolves.toMatchObject({ text: "done", finishReason: "stop" });

    expect(events.map((event) => event.kind)).toEqual([
      "call_start",
      "step_start",
      "step_end",
      "call_end",
    ]);
    expect(events[1]?.stepId).toMatch(/:step:0$/);
    expect(events[2]).toMatchObject({ status: "completed", finishReason: "stop" });
    expect(JSON.stringify(events)).not.toContain("private prompt");
  });

  it("keeps the model call successful when the real SDK lifecycle observer throws", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: "safe" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      },
    });
    const client = new AiSdkClient(() => model);

    await expect(
      client.call(
        baseLifecycleInput({
          onLifecycleEvent: () => {
            throw new Error("observer failure");
          },
        }),
      ),
    ).resolves.toMatchObject({ text: "safe" });
  });

  it("reports a real streaming abort as a cancelled lifecycle event", async () => {
    const controller = new AbortController();
    let streamReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      streamReady = resolve;
    });
    const model = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(streamController) {
            streamController.enqueue({ type: "stream-start", warnings: [] });
            abortSignal?.addEventListener("abort", () => {
              streamController.error(new DOMException("Aborted", "AbortError"));
            });
            streamReady();
          },
        }),
      }),
    });
    const events: NonNullable<ReturnType<typeof sanitizeLifecycleEvent>>[] = [];
    const client = new AiSdkClient(() => model);
    const pending = client.stream(
      baseLifecycleInput({
        abortSignal: controller.signal,
        onLifecycleEvent: (event) => events.push(event),
      }),
      {},
    );

    await ready;
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "error", status: "cancelled", errorCode: "cancelled" }),
    );
    expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
  });
});

describe("AI SDK 7 tool result output", () => {
  it("maps explicit failures to error-json/error-text and successes to json/text", () => {
    expect(toToolResultOutput('{"error":{"code":"denied"}}', true)).toEqual({
      type: "error-json",
      value: { error: { code: "denied" } },
    });
    expect(toToolResultOutput("provider failed", true)).toEqual({
      type: "error-text",
      value: "provider failed",
    });
    expect(toToolResultOutput('{"ok":true}', false)).toEqual({
      type: "json",
      value: { ok: true },
    });
    expect(toToolResultOutput("done", false)).toEqual({ type: "text", value: "done" });
  });

  it("replays explicit and legacy tool failures with SDK error output semantics", () => {
    const messages = toModelMessages([
      {
        role: "tool",
        content: '{"error":{"code":"wrong_stage"}}',
        toolCallId: "new_error",
        toolName: "invoke_skill",
        toolError: true,
      },
      {
        role: "tool",
        content: '{"error":{"code":"legacy"}}',
        toolCallId: "legacy_error",
        toolName: "invoke_skill",
      },
      {
        role: "tool",
        content: '{"error":"diagnostic field","ok":true}',
        toolCallId: "new_success",
        toolName: "read_project_state",
        toolError: false,
      },
    ]);

    expect(messages[0]).toMatchObject({ content: [{ output: { type: "error-json" } }] });
    expect(messages[1]).toMatchObject({ content: [{ output: { type: "error-json" } }] });
    expect(messages[2]).toMatchObject({ content: [{ output: { type: "json" } }] });
  });
});

describe("recoverableToolNameFromError", () => {
  it("treats a no-such-tool error as recoverable, returning the tool name", () => {
    const error = new NoSuchToolError({
      toolName: "request_user_feedback",
      availableTools: ["invoke_skill", "read_skill_resource"],
    });
    expect(recoverableToolNameFromError(error)).toBe("request_user_feedback");
  });

  it("treats any other error as fatal", () => {
    expect(recoverableToolNameFromError(new Error("provider exploded"))).toBeNull();
    expect(recoverableToolNameFromError("network")).toBeNull();
  });
});

describe("selectCompleteStreamText", () => {
  it("uses the final response text when streamed deltas are truncated", () => {
    expect(selectCompleteStreamText('{"genre":"x"', '{"genre":"x","premise":"y"}')).toBe(
      '{"genre":"x","premise":"y"}',
    );
  });

  it("keeps streamed text when the final response text is unavailable", () => {
    expect(selectCompleteStreamText("partial answer", "")).toBe("partial answer");
  });
});

describe("inline reasoning visibility guard", () => {
  it("strips inline think blocks from completed text", () => {
    expect(stripInlineReasoningBlocks("<think>先分析</think>\n最终正文")).toBe("最终正文");
    expect(stripInlineReasoningBlocks("最终正文\n<think>未闭合")).toBe("最终正文");
  });

  it("buffers split think markers so streaming UI only receives final content", () => {
    const visible: string[] = [];
    const reasoning: string[] = [];
    const filter = createInlineReasoningDeltaFilter(
      (text) => visible.push(text),
      (text) => reasoning.push(text),
    );

    filter.push("<thi");
    filter.push("nk>先分析一下");
    filter.push("</thi");
    filter.push("nk>第一段正文。");
    filter.flush();

    expect(visible.join("")).toBe("第一段正文。");
    expect(reasoning.join("")).toBe("先分析一下");
  });

  it("adds the visible-answer guard only once", () => {
    const guarded = withVisibleAnswerGuard("system prompt");

    expect(guarded).toContain("Visible output contract");
    expect(withVisibleAnswerGuard(guarded)).toBe(guarded);
  });
});

describe("provider reference file parts", () => {
  it("adds uploaded provider references to user model messages without changing transcript text", () => {
    const providerReference = { anthropic: "file_123" };
    const messages = toModelMessages([
      {
        role: "user",
        content: "请总结这个 PDF",
        files: [
          {
            mediaType: "application/pdf",
            filename: "story.pdf",
            providerReference,
          },
        ],
      },
    ]);

    expect(messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "请总结这个 PDF" },
          {
            type: "file",
            mediaType: "application/pdf",
            data: providerReference,
            filename: "story.pdf",
          },
        ],
      },
    ]);
  });

  it("skips invalid legacy file parts so old transcript data cannot crash conversion", () => {
    expect(
      filePartsForMessage([
        { mediaType: "", providerReference: { anthropic: "file_1" } },
        { mediaType: "application/pdf", providerReference: {} },
        { mediaType: "image/png", url: "not a url" },
      ]),
    ).toEqual([]);
  });
});

describe("normalizeTextProtocolToolCalls", () => {
  it("regression: DSML 工具调用文本不会作为用户可见回复泄露（20260623-agent-dsml-tool-call-leak.md）", () => {
    const raw = `<｜｜DSML｜｜tool_calls> <｜｜DSML｜｜invoke name="write_project_state"> <｜｜DSML｜｜parameter name="kind" string="true">episode_production_workspace</｜｜DSML｜｜parameter> <｜｜DSML｜｜parameter name="action" string="true">upsert</｜｜DSML｜｜parameter> <｜｜DSML｜｜parameter name="data" string="false">{"scriptEpisodeId":"sep_a614d7880f0a442b91f6","kind":"shooting_plan","content":"# EP01 导演拍摄计划"}</｜｜DSML｜｜parameter> </｜｜DSML｜｜invoke> </｜｜DSML｜｜tool_calls>`;

    const normalized = normalizeTextProtocolToolCalls(raw, []);

    expect(normalized.text).toBe("");
    expect(normalized.toolCalls).toEqual([
      {
        id: "dsml_0_0",
        name: "write_project_state",
        arguments: {
          kind: "episode_production_workspace",
          action: "upsert",
          data: {
            scriptEpisodeId: "sep_a614d7880f0a442b91f6",
            kind: "shooting_plan",
            content: "# EP01 导演拍摄计划",
          },
        },
      },
    ]);
  });

  it("strips DSML protocol text even when native tool calls already exist", () => {
    const existing = [{ id: "native_1", name: "write_project_state", arguments: { kind: "x" } }];
    const normalized = normalizeTextProtocolToolCalls(
      `visible<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state"></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>`,
      existing,
    );

    expect(normalized.text).toBe("visible");
    expect(normalized.toolCalls).toBe(existing);
  });

  it("regression: JSON-only DSML tool arguments do not become empty write calls (20260623-tool-call-empty-args.md)", () => {
    const raw = `<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state">
{"kind":"assets","action":"upsert","data":{"name":"asset_hero","assetType":"character"}}
</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>`;

    const normalized = normalizeTextProtocolToolCalls(raw, []);

    expect(normalized.text).toBe("");
    expect(normalized.toolCalls).toEqual([
      {
        id: "dsml_0_0",
        name: "write_project_state",
        arguments: {
          kind: "assets",
          action: "upsert",
          data: {
            name: "asset_hero",
            assetType: "character",
          },
        },
      },
    ]);
  });

  it("regression: wrapped DSML tool arguments do not become empty write calls (20260623-tool-call-empty-args.md)", () => {
    const raw = `<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state">
{"arguments":{"kind":"assets","data":{"name":"asset_location","assetType":"location"}}}
</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>`;

    const normalized = normalizeTextProtocolToolCalls(raw, []);

    expect(normalized.toolCalls[0]?.arguments).toEqual({
      kind: "assets",
      data: {
        name: "asset_location",
        assetType: "location",
      },
    });
  });
});

describe("normalizeToolCallArguments", () => {
  it("normalizes native string tool arguments into an object", () => {
    expect(
      normalizeToolCallArguments(
        '```json\n{"kind":"assets","data":{"name":"asset_prop","assetType":"prop"}}\n```',
      ),
    ).toEqual({
      kind: "assets",
      data: {
        name: "asset_prop",
        assetType: "prop",
      },
    });
  });
});

describe("createTextProtocolDeltaFilter", () => {
  it("regression: split DSML marker is buffered instead of streamed to the chat UI（20260623-agent-dsml-tool-call-leak.md）", () => {
    const visible: string[] = [];
    const filter = createTextProtocolDeltaFilter((text) => visible.push(text));

    filter.push("准备写入");
    filter.push("<｜｜DS");
    filter.push('ML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state">');
    filter.flush();

    expect(visible.join("")).toBe("准备写入");
  });
});

describe("normalizeFinishReason", () => {
  it("normalizes provider finish reasons and lets tool calls take precedence", () => {
    expect(normalizeFinishReason("stop")).toBe("stop");
    expect(normalizeFinishReason("length")).toBe("length");
    expect(normalizeFinishReason("stop", 1)).toBe("tool_call");
    expect(normalizeFinishReason("other")).toBe("unknown");
  });
});

describe("extractCacheUsageFromMetadata", () => {
  it("reads Anthropic camelCase cache token metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        anthropic: {
          cacheReadInputTokens: 120,
          cacheCreationInputTokens: 40,
        },
      }),
    ).toEqual({ cacheReadTokens: 120, cacheWriteTokens: 40 });
  });

  it("reads snake_case cache token metadata from compatible providers", () => {
    expect(
      extractCacheUsageFromMetadata({
        deepseek: {
          prompt_cache_hit_tokens: 300,
          prompt_cache_miss_tokens: 90,
        },
      }),
    ).toEqual({ cacheReadTokens: 300, cacheWriteTokens: undefined });
  });

  it("reads AI SDK OpenAI-compatible cachedPromptTokens metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        deepseek: {
          cachedPromptTokens: 512,
        },
      }),
    ).toEqual({ cacheReadTokens: 512, cacheWriteTokens: undefined });
  });

  it("reads nested OpenAI cached token details from provider metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        openai: {
          usage: {
            prompt_tokens_details: {
              cached_tokens: 2048,
              cache_write_tokens: 128,
            },
          },
        },
      }),
    ).toEqual({ cacheReadTokens: 2048, cacheWriteTokens: 128 });
  });
});

describe("toModelMessages", () => {
  it("keeps the pre-image pure-text provider payload byte-for-byte", () => {
    const baseline = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL("./fixtures/agent-message-text-payload.baseline.json", import.meta.url),
        ),
        "utf8",
      ),
    );
    const messages: AgentMessage[] = [
      { role: "user", content: "纯文本用户消息" },
      { role: "assistant", content: "纯文本助手消息" },
      {
        role: "tool",
        content: '{"ok":true}',
        toolCallId: "call-1",
        toolName: "read_project_state",
        toolError: false,
      },
    ];

    expect(JSON.stringify(toModelMessages(messages))).toBe(JSON.stringify(baseline));
  });

  it("maps image content blocks to the AI SDK image part without changing the text block", () => {
    const core = toModelMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "Extract the visible character traits." },
          { type: "image_url", image_url: { url: "https://assets.example.test/hero.png" } },
        ],
      },
    ]);

    expect(core).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Extract the visible character traits." },
          { type: "image", image: new URL("https://assets.example.test/hero.png") },
        ],
      },
    ]);
  });

  it("emits Anthropic cache-control provider options on the two durable breakpoints", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "dynamic project context", systemInjected: true },
      { role: "user", content: "write episode one" },
      { role: "assistant", content: "episode one draft" },
      { role: "user", content: "compression instruction", systemInjected: true },
    ];

    const core = toModelMessages(applyCacheMarkers(messages));

    expect(core.map((message) => "providerOptions" in message)).toEqual([false, true, true, false]);
    expect((core[1] as any).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    expect((core[2] as any).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  it("maps assistant reasoning into provider-facing content parts", () => {
    const core = toModelMessages([
      {
        role: "assistant",
        content: "",
        reasoning: "I need to inspect project assets first.",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
      },
    ]);

    expect(core).toEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "I need to inspect project assets first." },
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "read_project_state",
            input: { kind: "assets" },
          },
        ],
        providerOptions: {
          openaiCompatible: { reasoning_content: "I need to inspect project assets first." },
        },
      },
    ]);
  });

  it("maps assistant reasoning details with signatures and redacted parts", () => {
    const core = toModelMessages([
      {
        role: "assistant",
        content: "",
        reasoning: "fallback reasoning",
        reasoningDetails: [
          { type: "text", text: "signed reasoning", signature: "sig-1" },
          { type: "redacted", data: "opaque-reasoning-data" },
        ],
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
      },
    ]);

    expect(core[0]).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "signed reasoning",
          providerOptions: { anthropic: { signature: "sig-1" } },
        },
        {
          type: "reasoning",
          text: "",
          providerOptions: { anthropic: { redactedData: "opaque-reasoning-data" } },
        },
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "read_project_state",
          input: { kind: "assets" },
        },
      ],
      providerOptions: {
        openaiCompatible: { reasoning_content: "signed reasoning" },
      },
    });
  });
});

describe("skillEffortOptions", () => {
  it("returns no options when effort is missing", () => {
    expect(skillEffortOptions(undefined)).toEqual({});
    expect(skillEffortOptions("")).toEqual({});
  });

  it("maps low/medium/high SDK reasoning efforts with provider fallback", () => {
    expect(skillEffortOptions("low")).toEqual({
      reasoning: "low",
      providerOptions: {
        openai: { reasoningEffort: "low" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 1024 } },
      },
    });
    expect(skillEffortOptions("medium")).toEqual({
      reasoning: "medium",
      providerOptions: {
        openai: { reasoningEffort: "medium" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 4096 } },
      },
    });
    expect(skillEffortOptions("high")).toEqual({
      reasoning: "high",
      providerOptions: {
        openai: { reasoningEffort: "high" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 8192 } },
      },
    });
  });

  it("maps minimal/xhigh SDK reasoning efforts without anthropic budget", () => {
    expect(skillEffortOptions("minimal")).toEqual({
      reasoning: "minimal",
      providerOptions: {
        openai: { reasoningEffort: "minimal" },
      },
    });
    expect(skillEffortOptions("xhigh")).toEqual({
      reasoning: "xhigh",
      providerOptions: {
        openai: { reasoningEffort: "xhigh" },
      },
    });
    expect(skillEffortOptions("provider-default")).toEqual({
      reasoning: "provider-default",
      providerOptions: {
        openai: { reasoningEffort: "provider-default" },
      },
    });
    expect(skillEffortOptions("none")).toEqual({
      reasoning: "none",
      providerOptions: {
        openai: { reasoningEffort: "none" },
      },
    });
  });

  it("keeps numeric budget out of SDK reasoning field (provider private fallback only)", () => {
    expect(skillEffortOptions("2048")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "2048" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } },
      },
    });
    expect(skillEffortOptions("16384")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "16384" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 16384 } },
      },
    });
  });

  it("keeps custom non-SDK effort values out of the SDK reasoning field", () => {
    expect(skillEffortOptions("custom")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "custom" },
      },
    });
    expect(skillEffortOptions("invalid-effort")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "invalid-effort" },
      },
    });
  });

  it("does not surface reasoning when effort is a sub-threshold number", () => {
    // 数值 < 1024 不被 anthropicThinkingBudget 接受，但 openai reasoningEffort 仍透传
    expect(skillEffortOptions("512")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "512" },
      },
    });
  });
});

describe("normalizeSdkErrorCode", () => {
  it("用户取消（abort signal aborted）归一为 cancelled，不误报 timeout", () => {
    const abortError = new DOMException("aborted", "AbortError");
    expect(normalizeSdkErrorCode(abortError, true)).toBe("cancelled");
    // 即使 error 看起来像 timeout，aborted=true 优先
    const timeoutLikeError = new Error("LLM request timed out after 300000ms");
    timeoutLikeError.name = "TimeoutError";
    expect(normalizeSdkErrorCode(timeoutLikeError, true)).toBe("cancelled");
  });

  it("AbortError（aborted=false）归一为 cancelled", () => {
    const abortError = new DOMException("aborted", "AbortError");
    expect(normalizeSdkErrorCode(abortError, false)).toBe("cancelled");
    const customAbort = new Error("user aborted");
    customAbort.name = "AbortError";
    expect(normalizeSdkErrorCode(customAbort, false)).toBe("cancelled");
  });

  it("NoSuchToolError 归一为 unknown_tool（recoverable）", () => {
    const error = new NoSuchToolError({
      toolName: "missing_tool",
      availableTools: ["read_project_state"],
    });
    expect(normalizeSdkErrorCode(error, false)).toBe("unknown_tool");
    expect(isRecoverableSdkError("unknown_tool")).toBe(true);
  });

  it("TimeoutError 归一为 timeout", () => {
    const error = new Error("LLM request timed out after 300000ms");
    error.name = "TimeoutError";
    expect(normalizeSdkErrorCode(error, false)).toBe("timeout");
    expect(isRecoverableSdkError("timeout")).toBe(false);
  });

  it("error.isTimeout=true 归一为 timeout（AI SDK API call error）", () => {
    const error = new Error("request timed out");
    error.name = "AI_APICallError";
    Object.assign(error, { isTimeout: true });
    expect(normalizeSdkErrorCode(error, false)).toBe("timeout");
  });

  it("error.code 含 timeout 归一为 timeout", () => {
    const error = new Error("operation timed out");
    error.name = "Error";
    Object.assign(error, { code: "request_timeout" });
    expect(normalizeSdkErrorCode(error, false)).toBe("timeout");
  });

  it("AI_APICallError 归一为 provider_error", () => {
    const error = new Error("provider returned 500");
    error.name = "AI_APICallError";
    expect(normalizeSdkErrorCode(error, false)).toBe("provider_error");
    expect(isRecoverableSdkError("provider_error")).toBe(false);
  });

  it("AI_HTTPError 归一为 provider_error", () => {
    const error = new Error("HTTP 502");
    error.name = "AI_HTTPError";
    expect(normalizeSdkErrorCode(error, false)).toBe("provider_error");
  });

  it("error 含 responseBody 归一为 provider_error", () => {
    const error = new Error("provider error with body");
    Object.assign(error, { responseBody: '{"error":"rate limit"}' });
    expect(normalizeSdkErrorCode(error, false)).toBe("provider_error");
  });

  it("未知 error 归一为 unknown", () => {
    const error = new Error("something unexpected");
    expect(normalizeSdkErrorCode(error, false)).toBe("unknown");
    expect(isRecoverableSdkError("unknown")).toBe(false);
  });

  it("非 Error 值归一为 unknown", () => {
    expect(normalizeSdkErrorCode("network failure", false)).toBe("unknown");
    expect(normalizeSdkErrorCode(null, false)).toBe("unknown");
    expect(normalizeSdkErrorCode(undefined, false)).toBe("unknown");
  });

  it("lifecycleErrorCode 通过 normalizeSdkErrorCode 归一（向后兼容）", () => {
    const emitter = createLlmLifecycleEmitter(baseLifecycleInput({ onLifecycleEvent: () => {} }));
    // emitError 不抛错即可；lifecycleErrorCode 现在走 normalizeSdkErrorCode
    expect(() =>
      emitter.emitError(Object.assign(new Error("provider failed"), { code: "provider_error" })),
    ).not.toThrow();
  });
});

describe("DSML argument coercion", () => {
  const tools = [
    {
      name: "read_project_state",
      description: "read",
      parameters: {
        type: "object",
        properties: { kind: { type: "string" }, query: { type: "object" } },
      },
    },
  ] as never;
  const block = (body: string) =>
    `<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="read_project_state">${body}</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>`;
  const param = (name: string, string: string, value: string) =>
    `<｜｜DSML｜｜parameter name="${name}" string="${string}">${value}</｜｜DSML｜｜parameter>`;

  it("parses object parameters written as string JSON and unquotes quoted strings", () => {
    const { toolCalls } = normalizeTextProtocolToolCalls(
      block(
        param("kind", "true", '"script_workspace"') + param("query", "true", '{"kind":"strategy"}'),
      ),
      [],
      tools,
    );

    expect(toolCalls[0]?.arguments).toEqual({
      kind: "script_workspace",
      query: { kind: "strategy" },
    });
  });

  it("drops null object parameters and leaves unknown tools untouched", () => {
    const dropped = normalizeTextProtocolToolCalls(
      block(param("kind", "true", "novels") + param("query", "true", "null")),
      [],
      tools,
    );
    expect(dropped.toolCalls[0]?.arguments).toEqual({ kind: "novels" });

    const untouched = normalizeTextProtocolToolCalls(block(param("kind", "true", '"x"')), [], []);
    expect(untouched.toolCalls[0]?.arguments).toEqual({ kind: '"x"' });
  });
});

describe("余额不足降档 max_tokens 重试", () => {
  // OpenRouter 余额不足（402）的真实报错文案，可负担数量只出现在文本里。
  const OPENROUTER_402_MESSAGE =
    "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, " +
    "but can only afford 59636. To increase, visit https://openrouter.ai/settings/credits and add more credits";
  type MockCallOptions = Parameters<InstanceType<typeof MockLanguageModelV4>["doGenerate"]>[0];
  const affordError = () =>
    new APICallError({
      message: OPENROUTER_402_MESSAGE,
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 402,
      isRetryable: false,
    });
  const generateResult = (text: string) => ({
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop", raw: "stop" } as const,
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  });

  it("affordableOutputTokensFromError 解析「can only afford N」，其余文案返回 null", () => {
    expect(affordableOutputTokensFromError(OPENROUTER_402_MESSAGE)).toBe(59636);
    expect(affordableOutputTokensFromError("This request requires more credits.")).toBeNull();
    expect(affordableOutputTokensFromError("can only afford 0 tokens")).toBeNull();
    expect(affordableOutputTokensFromError("quota exceeded for model")).toBeNull();
  });

  it("call：请求的 max_tokens 超出余额时按可负担值降档重试一次", async () => {
    const calls: MockCallOptions[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        calls.push(options);
        if (calls.length === 1) throw affordError();
        return generateResult("ok");
      },
    });
    const client = new AiSdkClient(() => model);

    await expect(
      client.call(baseLifecycleInput({ maxOutputTokens: 65536 })),
    ).resolves.toMatchObject({ text: "ok" });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.maxOutputTokens).toBe(65536);
    expect(calls[1]?.maxOutputTokens).toBe(59636);
  });

  it("call：请求上限已在可负担范围内时不重试", async () => {
    let attempts = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        attempts += 1;
        throw affordError();
      },
    });
    const client = new AiSdkClient(() => model);

    await expect(client.call(baseLifecycleInput({ maxOutputTokens: 59636 }))).rejects.toThrow(
      APICallError,
    );
    expect(attempts).toBe(1);
  });

  it("call：与余额无关的 provider 错误不触发降档", async () => {
    let attempts = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        attempts += 1;
        throw new APICallError({
          message: "insufficient quota for org",
          url: "https://api.openai.com/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      },
    });
    const client = new AiSdkClient(() => model);

    await expect(client.call(baseLifecycleInput())).rejects.toThrow();
    expect(attempts).toBe(1);
  });

  it("stream：首次请求被拒时按可负担值降档重试一次", async () => {
    const calls: MockCallOptions[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options);
        if (calls.length === 1) throw affordError();
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({ type: "text-delta", id: "t1", delta: "ok" });
              controller.enqueue({ type: "text-end", id: "t1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    });
    const client = new AiSdkClient(() => model);

    await expect(
      client.stream(baseLifecycleInput({ maxOutputTokens: 65536 }), {}),
    ).resolves.toMatchObject({ text: "ok" });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.maxOutputTokens).toBe(65536);
    expect(calls[1]?.maxOutputTokens).toBe(59636);
  });
});
