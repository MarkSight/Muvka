import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";

describe("openai-compatible reasoning metadata", () => {
  it("passes provider message reasoning_content through to the request body", async () => {
    let requestBody: unknown;
    const provider = createOpenAICompatible({
      name: "deepseek",
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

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

    expect(requestBody).toMatchObject({
      messages: [
        { role: "user", content: "inspect assets" },
        {
          role: "assistant",
          // v2+ serializes empty-text-plus-tool-calls as null (OpenAI wire
          // convention); the invariant under test is reasoning_content passthrough.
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
});
