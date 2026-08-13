import { REQUIRED_TOOL_NUDGE } from "./continuation.js";
import { LlmExecutionError } from "./llmExecution.js";
import type { ToolRegistry } from "./toolRegistry.js";
import { isToolResultError } from "./toolResult.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmResponse,
  SkillActivationOptions,
  ToolContext,
  ToolVisibilityPolicy,
} from "./types.js";

/** Maximum number of times the required-tool nudge may be injected per sub-loop. */
const MAX_REQUIRED_TOOL_NUDGES = 2;

export interface ToolLoopOptions {
  system: string;
  messages: AgentMessage[];
  registry: ToolRegistry;
  context: ToolContext;
  policy?: ToolVisibilityPolicy;
  model?: string;
  effort?: string;
  completion?: SkillActivationOptions["completion"];
  requiredTools?: string[];
  maxRounds: number;
  scope: string;
  call: (input: LlmCallInput) => Promise<LlmResponse>;
}

export async function runToolLoop(
  options: ToolLoopOptions,
): Promise<{ text: string; messages: AgentMessage[] }> {
  const messages = [...options.messages];
  const successfulTools = new Set<string>();
  const requiredTools = [...new Set(options.requiredTools ?? [])];
  let lastToolRoundFingerprint = "";
  let requiredToolNudgeCount = 0;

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
      const missingRequiredTools = requiredTools.filter(
        (toolName) => !successfulTools.has(toolName),
      );
      if (missingRequiredTools.length > 0) {
        if (requiredToolNudgeCount < MAX_REQUIRED_TOOL_NUDGES) {
          requiredToolNudgeCount++;
          messages.push({
            role: "user",
            content: `${REQUIRED_TOOL_NUDGE}\nMissing required tool(s): ${missingRequiredTools.join(", ")}`,
            systemInjected: true,
          });
          continue;
        }
        // Nudge budget exhausted — fall through to normal completion.
      }
      return { text: response.text, messages };
    }

    messages.push({
      role: "assistant",
      content: response.text,
      reasoning: response.reasoning,
      reasoningDetails: response.reasoningDetails,
      toolCalls: response.toolCalls,
    });
    const roundResults: Array<{ call: (typeof response.toolCalls)[number]; result: unknown }> = [];
    for (const toolCall of response.toolCalls) {
      const result = normalizeToolResult(
        await options.registry.execute(toolCall.name, toolCall.arguments, options.context, {
          toolCallId: toolCall.id,
        }),
      );
      if (!isToolResultError(result)) successfulTools.add(toolCall.name);
      roundResults.push({ call: toolCall, result });
      messages.push({
        role: "tool",
        content: typeof result === "string" ? result : JSON.stringify(result),
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        toolError: isToolResultError(result),
      });
    }
    const toolRoundFingerprint = stableStringify(
      roundResults.map(({ call, result }) => ({
        name: call.name,
        arguments: call.arguments,
        result,
      })),
    );
    if (toolRoundFingerprint === lastToolRoundFingerprint) {
      const missingRequiredTools = requiredTools.filter(
        (toolName) => !successfulTools.has(toolName),
      );
      if (missingRequiredTools.length > 0) {
        throw new LlmExecutionError(
          "stalled",
          `Isolated skill repeated the same tool calls with unchanged results and made no progress: ${options.scope}.`,
        );
      }
      break;
    }
    lastToolRoundFingerprint = toolRoundFingerprint;
    if (
      options.completion === "tool_commit" &&
      requiredTools.length > 0 &&
      requiredTools.every((toolName) => successfulTools.has(toolName))
    ) {
      const confirmation = "已完成并保存。";
      messages.push({ role: "assistant", content: confirmation });
      return { text: confirmation, messages };
    }
  }

  const missingRequiredTools = requiredTools.filter((toolName) => !successfulTools.has(toolName));
  if (missingRequiredTools.length > 0) {
    throw new Error(`tool_round_limit:${options.scope}:${options.maxRounds}`);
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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
