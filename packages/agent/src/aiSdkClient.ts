import {
  type CoreMessage,
  type LanguageModel,
  NoSuchToolError,
  generateText,
  jsonSchema,
  streamText,
  tool,
} from "ai";
import type {
  AgentMessage,
  AgentReasoningDetail,
  LlmCallInput,
  LlmClient,
  LlmResponse,
  LlmStreamHandlers,
  ToolCall,
} from "./types.js";

/**
 * LlmClient implementation on the Vercel AI SDK. Works with any provider the
 * SDK supports (OpenAI-compatible, Anthropic, DeepSeek, Kimi/Moonshot,
 * OpenRouter…). Cache markers map to Anthropic cacheControl provider options;
 * OpenAI-compatible providers cache automatically on stable prefixes, so the
 * markers are simply ignored there.
 */
export class AiSdkClient implements LlmClient {
  constructor(private readonly resolveModel: (model?: string) => LanguageModel) {}

  private buildTools(input: LlmCallInput): Record<string, ReturnType<typeof tool>> {
    const tools: Record<string, ReturnType<typeof tool>> = {};
    for (const t of input.tools) {
      tools[t.name] = tool({
        description: t.description,
        parameters: jsonSchema(t.parameters as any),
      });
    }
    return tools;
  }

  async call(input: LlmCallInput): Promise<LlmResponse> {
    const tools = this.buildTools(input);
    const result = await generateText({
      model: this.resolveModel(input.model),
      system: input.system,
      messages: toCoreMessages(input.messages),
      ...(input.tools.length > 0 ? { tools } : {}),
      ...skillEffortOptions(input.effort),
      ...(input.maxOutputTokens ? { maxTokens: input.maxOutputTokens } : {}),
      maxSteps: 1,
      abortSignal: input.abortSignal,
    });

    const toolCalls: ToolCall[] = result.toolCalls.map((c) => ({
      id: c.toolCallId,
      name: c.toolName,
      arguments: (c.args ?? {}) as Record<string, unknown>,
    }));

    const cache = extractCacheUsageFromMetadata(result.providerMetadata);
    return {
      text: result.text,
      reasoning: result.reasoning,
      reasoningDetails: normalizeReasoningDetails(result.reasoningDetails),
      toolCalls,
      usage: {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        cacheReadTokens: cache.cacheReadTokens,
        cacheWriteTokens: cache.cacheWriteTokens,
      },
      finishReason: normalizeFinishReason(result.finishReason, toolCalls.length),
    };
  }

  /**
   * Streaming variant of `call`: same request/response contract, but text and
   * reasoning (e.g. deepseek-reasoner thinking) are surfaced incrementally
   * through the handlers while the full response is still returned at the end.
   */
  async stream(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse> {
    const tools = this.buildTools(input);
    const result = streamText({
      model: this.resolveModel(input.model),
      system: input.system,
      messages: toCoreMessages(input.messages),
      ...(input.tools.length > 0 ? { tools } : {}),
      ...skillEffortOptions(input.effort),
      ...(input.maxOutputTokens ? { maxTokens: input.maxOutputTokens } : {}),
      maxSteps: 1,
      abortSignal: input.abortSignal,
    });

    let streamedText = "";
    const toolCalls: ToolCall[] = [];
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") {
        streamedText += part.textDelta;
        handlers.onTextDelta?.(part.textDelta);
      } else if (part.type === "reasoning") {
        handlers.onReasoningDelta?.(part.textDelta);
      } else if (part.type === "tool-call") {
        toolCalls.push({
          id: part.toolCallId,
          name: part.toolName,
          arguments: (part.args ?? {}) as Record<string, unknown>,
        });
      } else if (part.type === "error") {
        // A call to a tool outside the current (policy-filtered) set must not
        // kill the turn. Surface it as a tool call so the registry returns a
        // recoverable "unknown_tool" result and the model can adapt next round.
        const recoverableTool = recoverableToolNameFromError(part.error);
        if (recoverableTool) {
          toolCalls.push({
            id: `nosuchtool_${toolCalls.length}`,
            name: recoverableTool,
            arguments: {},
          });
          continue;
        }
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }

    const finalText = selectCompleteStreamText(streamedText, await result.text.catch(() => ""));
    const usage = await result.usage;
    const reasoning = await result.reasoning;
    const reasoningDetails = normalizeReasoningDetails(await result.reasoningDetails);
    const providerMetadata = await result.providerMetadata;
    const finishReason = await result.finishReason;
    const cache = extractCacheUsageFromMetadata(providerMetadata);
    return {
      text: finalText,
      reasoning,
      reasoningDetails,
      toolCalls,
      usage: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cacheReadTokens: cache.cacheReadTokens,
        cacheWriteTokens: cache.cacheWriteTokens,
      },
      finishReason: normalizeFinishReason(finishReason, toolCalls.length),
    };
  }
}

export function normalizeFinishReason(reason: string | undefined, toolCallCount = 0) {
  if (toolCallCount > 0 || reason === "tool-calls") return "tool_call" as const;
  if (reason === "stop") return "stop" as const;
  if (reason === "length") return "length" as const;
  if (reason === "content-filter") return "content_filter" as const;
  if (reason === "error") return "error" as const;
  return "unknown" as const;
}

export function selectCompleteStreamText(streamedText: string, finalText: string): string {
  if (!finalText) return streamedText;
  if (!streamedText) return finalText;
  return finalText.length >= streamedText.length ? finalText : streamedText;
}

/**
 * A "no such tool" stream error is recoverable: the model called a tool that
 * isn't in the current (policy-filtered) set. Returns the offending tool name
 * so the caller can replay it as a tool call (→ registry "unknown_tool" result)
 * instead of crashing the turn. Any other error is fatal (returns null).
 */
export function recoverableToolNameFromError(error: unknown): string | null {
  if (NoSuchToolError.isInstance(error)) return error.toolName ?? "unknown";
  return null;
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

export function extractCacheUsageFromMetadata(metadata: unknown): {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} {
  const objects = flattenMetadataObjects(metadata);
  return {
    cacheReadTokens: firstNumber(objects, [
      "cacheReadInputTokens",
      "cache_read_input_tokens",
      "cacheReadTokens",
      "cache_read_tokens",
      "cachedPromptTokens",
      "cachedInputTokens",
      "cached_input_tokens",
      "cached_tokens",
      "promptCacheHitTokens",
      "prompt_cache_hit_tokens",
    ]),
    cacheWriteTokens: firstNumber(objects, [
      "cacheCreationInputTokens",
      "cache_creation_input_tokens",
      "cacheWriteTokens",
      "cache_write_tokens",
    ]),
  };
}

function flattenMetadataObjects(value: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  collectMetadataObjects(value, out, seen);
  return out;
}

function collectMetadataObjects(
  value: unknown,
  out: Record<string, unknown>[],
  seen: Set<object>,
): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectMetadataObjects(item, out, seen);
    return;
  }
  const object = value as Record<string, unknown>;
  out.push(object);
  for (const item of Object.values(object)) collectMetadataObjects(item, out, seen);
}

function firstNumber(objects: Record<string, unknown>[], keys: string[]): number | undefined {
  for (const object of objects) {
    for (const key of keys) {
      const value = numberOrUndefined(object[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

const CACHE_OPTIONS = {
  anthropic: { cacheControl: { type: "ephemeral" as const } },
};

type CoreProviderOptions = NonNullable<CoreMessage["providerOptions"]>;

export function skillEffortOptions(effort?: string) {
  if (!effort) return {};
  const anthropicBudget = anthropicThinkingBudget(effort);
  return {
    providerOptions: {
      openai: { reasoningEffort: effort },
      ...(anthropicBudget
        ? { anthropic: { thinking: { type: "enabled" as const, budgetTokens: anthropicBudget } } }
        : {}),
    },
  };
}

function anthropicThinkingBudget(effort: string): number | null {
  if (effort === "low") return 1024;
  if (effort === "medium") return 4096;
  if (effort === "high") return 8192;
  const parsed = Number(effort);
  return Number.isInteger(parsed) && parsed >= 1024 ? parsed : null;
}

/** Map internal messages to AI SDK CoreMessages, stripping internal flags. */
export function toCoreMessages(messages: AgentMessage[]): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") continue; // system is passed separately
    const reasoningPart = reasoningPartsForMessage(m);
    const providerOptions = providerOptionsForMessage(m, reasoningPart);
    const textPart = m.content ? [{ type: "text" as const, text: m.content }] : [];

    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: [
          ...reasoningPart,
          ...textPart,
          ...m.toolCalls.map((c) => ({
            type: "tool-call" as const,
            toolCallId: c.id,
            toolName: c.name,
            args: c.arguments,
          })),
        ],
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: m.toolCallId ?? "",
            toolName: m.toolName ?? "",
            result: safeParse(m.content),
          },
        ],
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else if (m.role === "user") {
      out.push({
        role: "user",
        content: m.content,
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else {
      out.push({
        role: "assistant",
        content: reasoningPart.length > 0 ? [...reasoningPart, ...textPart] : m.content,
        ...(providerOptions ? { providerOptions } : {}),
      });
    }
  }
  return out;
}

function providerOptionsForMessage(
  m: AgentMessage,
  reasoningParts: ReturnType<typeof reasoningPartsForMessage>,
) {
  const options: CoreProviderOptions = {
    ...(m.cacheMarker ? CACHE_OPTIONS : {}),
  };
  const reasoningContent = openAICompatibleReasoningContent(reasoningParts);
  if (reasoningContent) {
    options.openaiCompatible = { reasoning_content: reasoningContent };
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function openAICompatibleReasoningContent(
  reasoningParts: ReturnType<typeof reasoningPartsForMessage>,
): string | null {
  const text = reasoningParts
    .filter((part) => part.type === "reasoning")
    .map((part) => part.text)
    .join("");
  return text || null;
}

function reasoningPartsForMessage(m: AgentMessage) {
  if (m.reasoningDetails && m.reasoningDetails.length > 0) {
    return m.reasoningDetails.map((detail) =>
      detail.type === "redacted"
        ? { type: "redacted-reasoning" as const, data: detail.data }
        : { type: "reasoning" as const, text: detail.text, signature: detail.signature },
    );
  }
  return m.reasoning ? [{ type: "reasoning" as const, text: m.reasoning }] : [];
}

function normalizeReasoningDetails(details: unknown): AgentReasoningDetail[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const normalized: AgentReasoningDetail[] = [];
  for (const detail of details) {
    if (!detail || typeof detail !== "object") continue;
    const record = detail as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      normalized.push({
        type: "text",
        text: record.text,
        ...(typeof record.signature === "string" ? { signature: record.signature } : {}),
      });
    } else if (record.type === "redacted" && typeof record.data === "string") {
      normalized.push({ type: "redacted", data: record.data });
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
