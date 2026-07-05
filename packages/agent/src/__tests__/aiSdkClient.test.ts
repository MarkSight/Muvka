import { NoSuchToolError } from "ai";
import { describe, expect, it } from "vitest";
import {
  createInlineReasoningDeltaFilter,
  createLlmLifecycleEmitter,
  createTextProtocolDeltaFilter,
  extractCacheUsageFromMetadata,
  filePartsForMessage,
  normalizeFinishReason,
  normalizeTextProtocolToolCalls,
  normalizeToolCallArguments,
  recoverableToolNameFromError,
  sanitizeLifecycleEvent,
  selectCompleteStreamText,
  skillEffortOptions,
  stripInlineReasoningBlocks,
  toModelMessages,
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
  it("maps SDK reasoning efforts while preserving provider fallback options", () => {
    expect(skillEffortOptions("high")).toEqual({
      reasoning: "high",
      providerOptions: {
        openai: { reasoningEffort: "high" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 8192 } },
      },
    });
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
  });

  it("keeps provider-only effort values out of the SDK reasoning field", () => {
    expect(skillEffortOptions("2048")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "2048" },
        anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } },
      },
    });
    expect(skillEffortOptions("custom")).toEqual({
      providerOptions: {
        openai: { reasoningEffort: "custom" },
      },
    });
  });
});
