import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText } from "ai";
import { describe, expect, it } from "vitest";

function reasoningProviderWithFetch(captured: { body?: unknown; response: string }) {
  return createOpenAICompatible({
    name: "deepseek",
    apiKey: "test-key",
    baseURL: "https://example.test/v1",
    fetch: async (_url, init) => {
      captured.body = JSON.parse(String(init?.body));
      return new Response(captured.response, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

const NON_STREAMING_RESPONSE = JSON.stringify({
  id: "chatcmpl_test",
  object: "chat.completion",
  created: 0,
  model: "reasoner",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: "done" },
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const STREAMING_RESPONSE = JSON.stringify({
  id: "chatcmpl_stream",
  object: "chat.completion.chunk",
  created: 0,
  model: "reasoner",
  choices: [
    {
      index: 0,
      finish_reason: null,
      delta: { role: "assistant", content: "skill done" },
    },
  ],
});

describe("openai-compatible reasoning metadata", () => {
  it("主 turn: passes provider message reasoning_content through to the request body", async () => {
    const captured: { body?: unknown; response: string } = {
      response: NON_STREAMING_RESPONSE,
    };
    const provider = reasoningProviderWithFetch(captured);

    await generateText({
      model: provider("reasoner"),
      messages: [
        { role: "user", content: "inspect assets" },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "I need to inspect assets first." },
            {
              type: "tool-call",
              toolCallId: "c1",
              toolName: "read_project_state",
              input: { kind: "assets" },
            },
          ],
          providerOptions: {
            openaiCompatible: { reasoning_content: "I need to inspect assets first." },
          },
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "read_project_state",
              output: { type: "json", value: [{ id: "asset-1" }] },
            },
          ],
        },
      ],
    });

    expect(captured.body).toMatchObject({
      messages: [
        { role: "user", content: "inspect assets" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "I need to inspect assets first.",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "read_project_state",
                arguments: JSON.stringify({ kind: "assets" }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "c1",
          content: JSON.stringify([{ id: "asset-1" }]),
        },
      ],
    });
  });

  it("隔离 skill turn: streamText also passes reasoning_content through to the request body", async () => {
    const captured: { body?: unknown; response: string } = {
      response: STREAMING_RESPONSE,
    };
    const provider = reasoningProviderWithFetch(captured);

    const result = streamText({
      model: provider("reasoner"),
      messages: [
        { role: "user", content: "write episode one" },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "planning episode structure" },
            { type: "text", text: "" },
          ],
          providerOptions: {
            openaiCompatible: { reasoning_content: "planning episode structure" },
          },
        },
        { role: "user", content: "continue" },
      ],
    });

    for await (const _part of result.stream) {
      // consume the stream so the request fires
    }

    expect(captured.body).toMatchObject({
      messages: [
        { role: "user", content: "write episode one" },
        {
          role: "assistant",
          reasoning_content: "planning episode structure",
        },
        { role: "user", content: "continue" },
      ],
    });
  });

  it("OpenAI-compatible wire: response reasoning_content is parsed into reasoning text", async () => {
    const wireResponse = JSON.stringify({
      id: "chatcmpl_reasoning",
      object: "chat.completion",
      created: 0,
      model: "reasoner",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "visible answer",
            reasoning_content: "hidden thinking steps",
          },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
    const captured: { body?: unknown; response: string } = { response: wireResponse };
    const provider = reasoningProviderWithFetch(captured);

    const result = await generateText({
      model: provider("reasoner"),
      messages: [{ role: "user", content: "why did the model pause?" }],
    });

    // AI SDK 的 openai-compatible 适配器把 reasoning_content 映射到 reasoningText
    expect(result.reasoningText).toContain("hidden thinking steps");
    expect(result.text).toBe("visible answer");
  });

  it("主 turn without reasoning_content: request body omits the field", async () => {
    const captured: { body?: unknown; response: string } = {
      response: NON_STREAMING_RESPONSE,
    };
    const provider = reasoningProviderWithFetch(captured);

    await generateText({
      model: provider("reasoner"),
      messages: [
        { role: "user", content: "simple question" },
        { role: "assistant", content: "simple answer" },
        { role: "user", content: "follow up" },
      ],
    });

    const messages = (captured.body as { messages: Array<Record<string, unknown>> }).messages;
    expect(messages[1]).not.toHaveProperty("reasoning_content");
  });
});
