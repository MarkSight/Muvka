import type { ToolRegistry } from "./toolRegistry.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmResponse,
  ToolContext,
  ToolVisibilityPolicy,
} from "./types.js";

export interface ToolLoopOptions {
  system: string;
  messages: AgentMessage[];
  registry: ToolRegistry;
  context: ToolContext;
  policy?: ToolVisibilityPolicy;
  model?: string;
  effort?: string;
  maxRounds: number;
  scope: string;
  call: (input: LlmCallInput) => Promise<LlmResponse>;
}

export async function runToolLoop(
  options: ToolLoopOptions,
): Promise<{ text: string; messages: AgentMessage[] }> {
  const messages = [...options.messages];

  for (let round = 0; round < options.maxRounds; round++) {
    const response = await options.call({
      system: options.system,
      messages,
      tools: options.registry.serialize(options.policy),
      model: options.model,
      effort: options.effort,
      purpose: "isolated_skill",
    });

    if (response.toolCalls.length === 0) {
      messages.push({
        role: "assistant",
        content: response.text,
        reasoning: response.reasoning,
        reasoningDetails: response.reasoningDetails,
      });
      return { text: response.text, messages };
    }

    messages.push({
      role: "assistant",
      content: response.text,
      reasoning: response.reasoning,
      reasoningDetails: response.reasoningDetails,
      toolCalls: response.toolCalls,
    });
    for (const toolCall of response.toolCalls) {
      const result = normalizeToolResult(
        await options.registry.execute(toolCall.name, toolCall.arguments, options.context),
      );
      messages.push({
        role: "tool",
        content: typeof result === "string" ? result : JSON.stringify(result),
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
    }
  }

  // Round budget exhausted. An arbitrary round cap must never turn into a hard
  // failure that discards everything the subagent produced. Ask once more
  // WITHOUT tools so the model is forced to return a final text answer using
  // what it has gathered so far.
  const finalResponse = await options.call({
    system: options.system,
    messages,
    tools: [],
    model: options.model,
    effort: options.effort,
    purpose: "isolated_skill",
  });
  messages.push({
    role: "assistant",
    content: finalResponse.text,
    reasoning: finalResponse.reasoning,
    reasoningDetails: finalResponse.reasoningDetails,
  });
  return { text: finalResponse.text, messages };
}

function normalizeToolResult(result: unknown): unknown {
  return result === undefined ? null : result;
}
