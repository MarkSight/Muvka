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
      system: withVisibleAnswerGuard(input.system),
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
      arguments: normalizeToolCallArguments(c.args),
    }));
    const normalized = normalizeTextProtocolToolCalls(result.text, toolCalls);

    const cache = extractCacheUsageFromMetadata(result.providerMetadata);
    return {
      text: stripInlineReasoningBlocks(normalized.text),
      reasoning: result.reasoning,
      reasoningDetails: normalizeReasoningDetails(result.reasoningDetails),
      toolCalls: normalized.toolCalls,
      usage: {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        cacheReadTokens: cache.cacheReadTokens,
        cacheWriteTokens: cache.cacheWriteTokens,
      },
      finishReason: normalizeFinishReason(result.finishReason, normalized.toolCalls.length),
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
      system: withVisibleAnswerGuard(input.system),
      messages: toCoreMessages(input.messages),
      ...(input.tools.length > 0 ? { tools } : {}),
      ...skillEffortOptions(input.effort),
      ...(input.maxOutputTokens ? { maxTokens: input.maxOutputTokens } : {}),
      maxSteps: 1,
      abortSignal: input.abortSignal,
    });

    let streamedText = "";
    const toolCalls: ToolCall[] = [];
    const inlineReasoningFilter = createInlineReasoningDeltaFilter(
      (text) => {
        handlers.onTextDelta?.(text);
      },
      (text) => {
        handlers.onReasoningDelta?.(text);
      },
    );
    const textDeltaFilter = createTextProtocolDeltaFilter((text) => {
      inlineReasoningFilter.push(text);
    });
    const flushTextFilters = () => {
      textDeltaFilter.flush();
      inlineReasoningFilter.flush();
    };
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") {
        streamedText += part.textDelta;
        textDeltaFilter.push(part.textDelta);
      } else if (part.type === "reasoning") {
        handlers.onReasoningDelta?.(part.textDelta);
      } else if (part.type === "tool-call") {
        toolCalls.push({
          id: part.toolCallId,
          name: part.toolName,
          arguments: normalizeToolCallArguments(part.args),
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
    flushTextFilters();

    const finalText = stripInlineReasoningBlocks(
      selectCompleteStreamText(streamedText, await result.text.catch(() => "")),
    );
    const normalized = normalizeTextProtocolToolCalls(finalText, toolCalls);
    const usage = await result.usage;
    const reasoning = await result.reasoning;
    const reasoningDetails = normalizeReasoningDetails(await result.reasoningDetails);
    const providerMetadata = await result.providerMetadata;
    const finishReason = await result.finishReason;
    const cache = extractCacheUsageFromMetadata(providerMetadata);
    return {
      text: stripInlineReasoningBlocks(normalized.text),
      reasoning,
      reasoningDetails,
      toolCalls: normalized.toolCalls,
      usage: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cacheReadTokens: cache.cacheReadTokens,
        cacheWriteTokens: cache.cacheWriteTokens,
      },
      finishReason: normalizeFinishReason(finishReason, normalized.toolCalls.length),
    };
  }
}

const DSML_TOOL_CALLS_START = "<｜｜DSML｜｜tool_calls>";
const DSML_TOOL_CALLS_END = "</｜｜DSML｜｜tool_calls>";
const VISIBLE_ANSWER_SYSTEM_GUARD =
  "Visible output contract: never include hidden reasoning, chain-of-thought, draft notes, self-checks, or <think>...</think> blocks in the visible answer. Return only the final requested content.";

export function withVisibleAnswerGuard(system: string): string {
  return system.includes(VISIBLE_ANSWER_SYSTEM_GUARD)
    ? system
    : `${system}\n\n${VISIBLE_ANSWER_SYSTEM_GUARD}`;
}

export function normalizeTextProtocolToolCalls(
  text: string,
  existingToolCalls: ToolCall[],
): { text: string; toolCalls: ToolCall[] } {
  if (!text.includes(DSML_TOOL_CALLS_START)) return { text, toolCalls: existingToolCalls };

  const parsed: ToolCall[] = [];
  let visibleText = "";
  let cursor = 0;
  let blockIndex = 0;

  while (cursor < text.length) {
    const start = text.indexOf(DSML_TOOL_CALLS_START, cursor);
    if (start < 0) {
      visibleText += text.slice(cursor);
      break;
    }
    visibleText += text.slice(cursor, start);
    const contentStart = start + DSML_TOOL_CALLS_START.length;
    const end = text.indexOf(DSML_TOOL_CALLS_END, contentStart);
    if (end < 0) break;

    const block = text.slice(contentStart, end);
    parsed.push(...parseTextProtocolToolCalls(block, blockIndex));
    blockIndex += 1;
    cursor = end + DSML_TOOL_CALLS_END.length;
  }

  return {
    text: visibleText.trim(),
    toolCalls: existingToolCalls.length > 0 ? existingToolCalls : parsed,
  };
}

export function stripInlineReasoningBlocks(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<think\b[^>]*>[\s\S]*$/i, "")
    .trim();
}

export function createInlineReasoningDeltaFilter(
  onVisibleText: (text: string) => void,
  onReasoningText?: (text: string) => void,
): {
  push(delta: string): void;
  flush(): void;
} {
  let pending = "";
  let suppressingReasoning = false;
  const startNeedle = "<think";
  const endNeedle = "</think>";
  const startTail = startNeedle.length - 1;
  const endTail = endNeedle.length - 1;

  const indexOfLower = (needle: string) => pending.toLowerCase().indexOf(needle);

  return {
    push(delta: string) {
      pending += delta;
      while (pending) {
        if (suppressingReasoning) {
          const end = indexOfLower(endNeedle);
          if (end < 0) {
            const emitLength = Math.max(0, pending.length - endTail);
            if (emitLength > 0) {
              onReasoningText?.(pending.slice(0, emitLength));
              pending = pending.slice(emitLength);
            }
            return;
          }
          if (end > 0) onReasoningText?.(pending.slice(0, end));
          pending = pending.slice(end + endNeedle.length);
          suppressingReasoning = false;
          continue;
        }

        const start = indexOfLower(startNeedle);
        if (start < 0) {
          const emitLength = Math.max(0, pending.length - startTail);
          if (emitLength > 0) {
            onVisibleText(pending.slice(0, emitLength));
            pending = pending.slice(emitLength);
          }
          return;
        }

        const tagEnd = pending.indexOf(">", start);
        if (tagEnd < 0) {
          if (start > 0) onVisibleText(pending.slice(0, start));
          pending = pending.slice(start);
          return;
        }

        if (start > 0) onVisibleText(pending.slice(0, start));
        pending = pending.slice(tagEnd + 1);
        suppressingReasoning = true;
      }
    },
    flush() {
      if (pending) {
        if (suppressingReasoning) onReasoningText?.(pending);
        else if (!pending.toLowerCase().startsWith(startNeedle)) onVisibleText(pending);
      }
      pending = "";
    },
  };
}

export function createTextProtocolDeltaFilter(onVisibleText: (text: string) => void): {
  push(delta: string): void;
  flush(): void;
} {
  let pending = "";
  let suppressingToolProtocol = false;
  const maxMarkerTail = DSML_TOOL_CALLS_START.length - 1;

  return {
    push(delta: string) {
      if (suppressingToolProtocol) return;
      pending += delta;
      const markerIndex = pending.indexOf(DSML_TOOL_CALLS_START);
      if (markerIndex >= 0) {
        const visible = pending.slice(0, markerIndex);
        if (visible) onVisibleText(visible);
        pending = "";
        suppressingToolProtocol = true;
        return;
      }

      if (pending.length > maxMarkerTail) {
        const visibleLength = pending.length - maxMarkerTail;
        const visible = pending.slice(0, visibleLength);
        pending = pending.slice(visibleLength);
        if (visible) onVisibleText(visible);
      }
    },
    flush() {
      if (!suppressingToolProtocol && pending) onVisibleText(pending);
      pending = "";
    },
  };
}

function parseTextProtocolToolCalls(block: string, blockIndex: number): ToolCall[] {
  const calls: ToolCall[] = [];
  const invokePattern = /<｜｜DSML｜｜invoke\s+name="([^"]+)">([\s\S]*?)<\/｜｜DSML｜｜invoke>/g;
  let invokeMatch: RegExpExecArray | null;
  let callIndex = 0;
  while (true) {
    invokeMatch = invokePattern.exec(block);
    if (!invokeMatch) break;
    const name = invokeMatch[1];
    const body = invokeMatch[2] ?? "";
    if (!name) continue;
    calls.push({
      id: `dsml_${blockIndex}_${callIndex}`,
      name,
      arguments: parseTextProtocolArguments(body),
    });
    callIndex += 1;
  }
  return calls;
}

function parseTextProtocolArguments(body: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const parameterPattern =
    /<｜｜DSML｜｜parameter\s+name="([^"]+)"(?:\s+string="([^"]+)")?>([\s\S]*?)<\/｜｜DSML｜｜parameter>/g;
  let match: RegExpExecArray | null;
  while (true) {
    match = parameterPattern.exec(body);
    if (!match) break;
    const name = match[1];
    if (!name) continue;
    const stringAttr = match[2];
    const rawValue = (match[3] ?? "").trim();
    args[name] = stringAttr === "false" ? parseProtocolJsonValue(rawValue) : rawValue;
  }
  return Object.keys(args).length > 0 ? args : normalizeToolCallArguments(body);
}

function parseProtocolJsonValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function normalizeToolCallArguments(value: unknown): Record<string, unknown> {
  const object = parseToolCallArgumentObject(value);
  return object ? unwrapToolCallArguments(object) : {};
}

function parseToolCallArgumentObject(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) return value;
  if (typeof value !== "string") return null;

  const trimmed = stripJsonCodeFence(value.trim());
  if (!trimmed) return null;

  const direct = parseJsonObject(trimmed);
  if (direct) return direct;

  const extracted = extractFirstJsonObject(trimmed);
  return extracted ? parseJsonObject(extracted) : null;
}

function stripJsonCodeFence(value: string): string {
  const match = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (match?.[1] ?? value).trim();
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractFirstJsonObject(value: string): string | null {
  const start = value.indexOf("{");
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < value.length; i += 1) {
    const char = value[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return value.slice(start, i + 1);
    }
  }
  return null;
}

function unwrapToolCallArguments(object: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(object);
  if (keys.length !== 1) return object;

  for (const key of ["arguments", "args", "parameters"]) {
    if (keys[0] !== key) continue;
    const nested = object[key];
    if (isPlainRecord(nested)) return nested;
    if (typeof nested === "string") {
      const parsed = parseToolCallArgumentObject(nested);
      if (parsed) return unwrapToolCallArguments(parsed);
    }
  }
  return object;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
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
