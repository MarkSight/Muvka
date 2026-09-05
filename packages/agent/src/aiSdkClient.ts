import {
  type ImagePart,
  type LanguageModel,
  type ModelMessage,
  NoSuchToolError,
  type TextPart,
  generateText,
  isStepCount,
  jsonSchema,
  streamText,
  tool,
} from "ai";
import { agentMessageText } from "./types.js";
import type {
  AgentMessage,
  AgentMessageFile,
  AgentReasoningDetail,
  LlmCallInput,
  LlmClient,
  LlmFinishReason,
  LlmLifecycleEvent,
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
        inputSchema: jsonSchema(t.parameters as any),
      });
    }
    return tools;
  }

  async call(input: LlmCallInput): Promise<LlmResponse> {
    const lifecycle = createLlmLifecycleEmitter(input);
    const tools = this.buildTools(input);
    const requestOptions = qwenCompatibilityOptions(input);
    const run = (textProtocolFallback = false) =>
      generateText({
        model: this.resolveModel(input.model),
        instructions: textProtocolFallback
          ? withTextProtocolToolFallback(input.system, input.tools)
          : requestOptions.instructions,
        messages: toModelMessages(input.messages),
        ...(input.tools.length > 0 ? { tools } : {}),
        ...(textProtocolFallback || requestOptions.toolChoice
          ? { toolChoice: "none" as const }
          : {}),
        ...skillEffortOptions(input.effort),
        ...(requestOptions.providerOptions
          ? { providerOptions: requestOptions.providerOptions }
          : {}),
        ...(requestOptions.maxOutputTokens !== undefined
          ? { maxOutputTokens: requestOptions.maxOutputTokens }
          : {}),
        stopWhen: isStepCount(1),
        abortSignal: input.abortSignal,
        onStart: () => lifecycle.emit({ kind: "call_start", status: "started" }),
        onStepStart: ({ stepNumber }) =>
          lifecycle.emit({
            kind: "step_start",
            status: "started",
            stepId: `${lifecycle.callId}:step:${stepNumber}`,
          }),
        onStepFinish: ({ stepNumber, finishReason }) =>
          lifecycle.emit({
            kind: "step_end",
            status: "completed",
            stepId: `${lifecycle.callId}:step:${stepNumber}`,
            finishReason: normalizeFinishReason(finishReason),
          }),
      });
    try {
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run();
      } catch (error) {
        if (!isMissingToolParserError(error) || input.tools.length === 0) throw error;
        result = await run(true);
      }

      const toolCalls: ToolCall[] = result.toolCalls.map((c) => ({
        id: c.toolCallId,
        name: c.toolName,
        arguments: normalizeToolCallArguments(c.input),
      }));
      for (const call of toolCalls) lifecycle.emitToolSummary(call);
      const normalized = normalizeTextProtocolToolCalls(result.text, toolCalls);

      const cache = extractCacheUsage(result.usage, result.providerMetadata);
      const response = {
        text: stripInlineReasoningBlocks(normalized.text),
        reasoning: result.reasoningText,
        reasoningDetails: normalizeReasoningDetails(result.reasoning),
        toolCalls: normalized.toolCalls,
        usage: {
          promptTokens: result.usage.inputTokens ?? 0,
          completionTokens: result.usage.outputTokens ?? 0,
          cacheReadTokens: cache.cacheReadTokens,
          cacheWriteTokens: cache.cacheWriteTokens,
        },
        finishReason: normalizeFinishReason(result.finishReason, normalized.toolCalls.length),
      };
      lifecycle.emit({
        kind: "call_end",
        status: "completed",
        finishReason: response.finishReason,
        usage: response.usage,
      });
      return response;
    } catch (error) {
      lifecycle.emitError(error);
      throw error;
    }
  }

  /**
   * Streaming variant of `call`: same request/response contract, but text and
   * reasoning (e.g. deepseek-reasoner thinking) are surfaced incrementally
   * through the handlers while the full response is still returned at the end.
   */
  async stream(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse> {
    const lifecycle = createLlmLifecycleEmitter(input);
    const tools = this.buildTools(input);
    const requestOptions = qwenCompatibilityOptions(input);
    const run = (textProtocolFallback = false) =>
      streamText({
        model: this.resolveModel(input.model),
        instructions: textProtocolFallback
          ? withTextProtocolToolFallback(input.system, input.tools)
          : requestOptions.instructions,
        messages: toModelMessages(input.messages),
        ...(input.tools.length > 0 ? { tools } : {}),
        ...(textProtocolFallback || requestOptions.toolChoice
          ? { toolChoice: "none" as const }
          : {}),
        ...skillEffortOptions(input.effort),
        ...(requestOptions.providerOptions
          ? { providerOptions: requestOptions.providerOptions }
          : {}),
        ...(requestOptions.maxOutputTokens !== undefined
          ? { maxOutputTokens: requestOptions.maxOutputTokens }
          : {}),
        stopWhen: isStepCount(1),
        abortSignal: input.abortSignal,
        onStart: () => lifecycle.emit({ kind: "call_start", status: "started" }),
        onStepStart: ({ stepNumber }) =>
          lifecycle.emit({
            kind: "step_start",
            status: "started",
            stepId: `${lifecycle.callId}:step:${stepNumber}`,
          }),
        onStepFinish: ({ stepNumber, finishReason }) =>
          lifecycle.emit({
            kind: "step_end",
            status: "completed",
            stepId: `${lifecycle.callId}:step:${stepNumber}`,
            finishReason: normalizeFinishReason(finishReason),
          }),
        onAbort: () =>
          lifecycle.emit({
            kind: "error",
            status: "cancelled",
            errorCode: "cancelled",
            finishReason: "error",
          }),
      });
    const consume = async (result: ReturnType<typeof run>): Promise<LlmResponse> => {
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
      for await (const part of result.stream) {
        if (part.type === "text-delta") {
          streamedText += part.text;
          textDeltaFilter.push(part.text);
        } else if (part.type === "reasoning-delta") {
          handlers.onReasoningDelta?.(part.text);
        } else if (part.type === "tool-call") {
          const call = {
            id: part.toolCallId,
            name: part.toolName,
            arguments: normalizeToolCallArguments(part.input),
          };
          toolCalls.push(call);
          lifecycle.emitToolSummary(call);
        } else if (part.type === "error") {
          // A call to a tool outside the current (policy-filtered) set must not
          // kill the turn. Surface it as a tool call so the registry returns a
          // recoverable "unknown_tool" result and the model can adapt next round.
          const recoverableTool = recoverableToolNameFromError(part.error);
          if (recoverableTool) {
            const call = {
              id: `nosuchtool_${toolCalls.length}`,
              name: recoverableTool,
              arguments: {},
            };
            toolCalls.push(call);
            lifecycle.emitToolSummary(call);
            continue;
          }
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
      }
      flushTextFilters();

      const finalText = stripInlineReasoningBlocks(
        selectCompleteStreamText(streamedText, await Promise.resolve(result.text).catch(() => "")),
      );
      const normalized = normalizeTextProtocolToolCalls(finalText, toolCalls);
      const usage = await result.usage;
      const reasoning = await result.reasoningText;
      const reasoningDetails = normalizeReasoningDetails(await result.reasoning);
      const providerMetadata = await result.providerMetadata;
      const finishReason = await result.finishReason;
      const cache = extractCacheUsage(usage, providerMetadata);
      const response = {
        text: stripInlineReasoningBlocks(normalized.text),
        reasoning,
        reasoningDetails,
        toolCalls: normalized.toolCalls,
        usage: {
          promptTokens: usage.inputTokens ?? 0,
          completionTokens: usage.outputTokens ?? 0,
          cacheReadTokens: cache.cacheReadTokens,
          cacheWriteTokens: cache.cacheWriteTokens,
        },
        finishReason: normalizeFinishReason(finishReason, normalized.toolCalls.length),
      };
      lifecycle.emit({
        kind: "call_end",
        status: "completed",
        finishReason: response.finishReason,
        usage: response.usage,
      });
      return response;
    };
    try {
      try {
        return await consume(run());
      } catch (error) {
        if (!isMissingToolParserError(error) || input.tools.length === 0) throw error;
        return await consume(run(true));
      }
    } catch (error) {
      lifecycle.emitError(error);
      throw error;
    }
  }
}

const DSML_TOOL_CALLS_START = "<｜｜DSML｜｜tool_calls>";
const DSML_TOOL_CALLS_END = "</｜｜DSML｜｜tool_calls>";
const VISIBLE_ANSWER_SYSTEM_GUARD =
  "Visible output contract: never include hidden reasoning, chain-of-thought, draft notes, self-checks, or <think>...</think> blocks in the visible answer. Return only the final requested content.";
const QWEN_TEXT_TOOL_PROTOCOL =
  'Qwen compatibility contract: this endpoint does not support native automatic tool choice. When a tool is needed, emit only the textual DSML tool protocol below; do not emit a native tool-call wrapper, Markdown, or explanatory text. Use the exact tool name and JSON-compatible parameter values. For string values set string="true"; for objects, arrays, numbers, booleans, and null set string="false". A no-argument tool uses an empty invoke element. Format: <｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="tool_name"><｜｜DSML｜｜parameter name="field" string="false">JSON_VALUE</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>. If no tool is needed, answer normally while following the requested output schema.';
// Must track the running local Qwen service's actual --max-model-len
// (currently 262144 / 256k). Keep the caller's larger budget intent, but
// never send a request the service rejects.
const QWEN_MAX_OUTPUT_TOKENS = 262144;
let lifecycleCallCounter = 0;

export function qwenCompatibilityOptions(input: LlmCallInput): {
  instructions: string;
  toolChoice?: "none";
  providerOptions?: LlmCallInput["providerOptions"];
  maxOutputTokens?: number;
} {
  const instructions = withVisibleAnswerGuard(input.system);
  if (!isQwenModel(input.model)) {
    return {
      instructions,
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    };
  }

  const useNativeTools = qwenNativeToolsEnabled();
  const providerOptions = {
    ...(input.providerOptions ?? {}),
    openaiCompatible: {
      ...(input.providerOptions?.openaiCompatible ?? {}),
      chat_template_kwargs: { enable_thinking: false },
      ...(useNativeTools ? { parallel_tool_calls: false } : {}),
    },
  } satisfies NonNullable<LlmCallInput["providerOptions"]>;

  // Passing the full context limit as max_tokens leaves no room for the
  // prompt. Omit the field for oversized caller budgets so vLLM computes the
  // remaining output budget from the actual prompt length.
  const maxOutputTokens =
    input.maxOutputTokens === undefined || input.maxOutputTokens >= QWEN_MAX_OUTPUT_TOKENS
      ? undefined
      : Math.min(input.maxOutputTokens, QWEN_MAX_OUTPUT_TOKENS);

  return {
    instructions:
      input.tools.length > 0 && !useNativeTools
        ? `${instructions}\n\n${QWEN_TEXT_TOOL_PROTOCOL}\nAvailable tools:\n${input.tools
            .map((toolDefinition) =>
              JSON.stringify({
                name: toolDefinition.name,
                description: toolDefinition.description,
                parameters: toolDefinition.parameters,
              }),
            )
            .join("\n")}`
        : instructions,
    ...(input.tools.length > 0 && !useNativeTools ? { toolChoice: "none" as const } : {}),
    providerOptions,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

function isQwenModel(model?: string): boolean {
  return typeof model === "string" && /qwen/i.test(model);
}

function qwenNativeToolsEnabled(): boolean {
  return typeof process !== "undefined" && process.env.MARKARTLAND_QWEN_NATIVE_TOOLS === "true";
}

type LlmLifecycleDraft = Partial<LlmLifecycleEvent> & Pick<LlmLifecycleEvent, "kind" | "status">;

export function createLlmLifecycleEmitter(input: LlmCallInput): {
  readonly callId: string;
  emit(event: LlmLifecycleDraft): void;
  emitToolSummary(call: Pick<ToolCall, "id" | "name">): void;
  emitError(error: unknown): void;
} {
  const startedAtMs = Date.now();
  const callId = `llm_${startedAtMs.toString(36)}_${++lifecycleCallCounter}`;
  let terminalEmitted = false;
  const base = {
    callId,
    idSource: "generated" as const,
    model: input.model,
    purpose: input.purpose,
    inputToolNames: input.tools.map((toolDef) => toolDef.name),
  };
  const emit = (event: LlmLifecycleDraft) => {
    if (!input.onLifecycleEvent) return;
    const terminal = event.kind === "call_end" || event.kind === "error";
    if (terminal && terminalEmitted) return;
    if (terminal) terminalEmitted = true;
    try {
      const nowMs = Date.now();
      const summary = sanitizeLifecycleEvent({
        ...base,
        timestampMs: nowMs,
        ...(event.kind === "call_start" ? { startedAtMs } : {}),
        ...(event.kind === "call_end" || event.kind === "error"
          ? { startedAtMs, endedAtMs: nowMs, durationMs: nowMs - startedAtMs }
          : {}),
        ...event,
      });
      if (summary) input.onLifecycleEvent(summary);
    } catch {
      // Lifecycle audit is an observer; it must never change model execution.
    }
  };
  return {
    callId,
    emit,
    emitToolSummary(call) {
      const toolStartedAtMs = Date.now();
      emit({
        kind: "tool_start",
        status: "started",
        toolCallId: call.id,
        toolName: call.name,
        startedAtMs: toolStartedAtMs,
        idSource: call.id ? "sdk" : "generated",
      });
      const toolEndedAtMs = Date.now();
      emit({
        kind: "tool_end",
        status: "completed",
        toolCallId: call.id,
        toolName: call.name,
        startedAtMs: toolStartedAtMs,
        endedAtMs: toolEndedAtMs,
        durationMs: toolEndedAtMs - toolStartedAtMs,
        performance: { toolDurationMs: toolEndedAtMs - toolStartedAtMs },
        idSource: call.id ? "sdk" : "generated",
      });
    },
    emitError(error) {
      emit({
        kind: "error",
        status: input.abortSignal?.aborted ? "cancelled" : "failed",
        errorCode: lifecycleErrorCode(error, input.abortSignal?.aborted),
        finishReason: "error",
      });
    },
  };
}

export function sanitizeLifecycleEvent(value: unknown): LlmLifecycleEvent | null {
  if (!isPlainRecord(value)) return null;
  const kind = lifecycleKind(value.kind);
  const status = lifecycleStatus(value.status);
  const timestampMs = normalizeNonNegativeNumber(value.timestampMs) ?? Date.now();
  const callId =
    typeof value.callId === "string" && value.callId.trim() ? value.callId : `llm_${timestampMs}`;
  const summary: LlmLifecycleEvent = {
    kind,
    status,
    callId,
    idSource: value.idSource === "sdk" ? "sdk" : "generated",
    timestampMs,
  };
  if (typeof value.model === "string" && value.model) summary.model = value.model;
  assignPurpose(summary, value.purpose);
  if (Array.isArray(value.inputToolNames)) {
    summary.inputToolNames = value.inputToolNames.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
  }
  if (typeof value.stepId === "string" && value.stepId) summary.stepId = value.stepId;
  if (typeof value.toolCallId === "string" && value.toolCallId) {
    summary.toolCallId = value.toolCallId;
  }
  if (typeof value.toolName === "string" && value.toolName) summary.toolName = value.toolName;
  const startedAtMs = normalizeNonNegativeNumber(value.startedAtMs);
  if (startedAtMs !== undefined) summary.startedAtMs = startedAtMs;
  const endedAtMs = normalizeNonNegativeNumber(value.endedAtMs);
  if (endedAtMs !== undefined) summary.endedAtMs = endedAtMs;
  if (value.durationMs === null) summary.durationMs = null;
  else {
    const durationMs = normalizeNonNegativeNumber(value.durationMs);
    if (durationMs !== undefined) summary.durationMs = durationMs;
  }
  assignOptionalFinishReason(summary, value.finishReason);
  if (typeof value.errorCode === "string" && value.errorCode) summary.errorCode = value.errorCode;
  else if (value.errorCode === null) summary.errorCode = null;
  assignOptionalUsage(summary, value.usage);
  assignOptionalPerformance(summary, value.performance);
  if (value.normalized === true) summary.normalized = true;
  return summary;
}

function lifecycleKind(value: unknown): LlmLifecycleEvent["kind"] {
  return value === "call_start" ||
    value === "call_end" ||
    value === "step_start" ||
    value === "step_end" ||
    value === "tool_start" ||
    value === "tool_end" ||
    value === "error"
    ? value
    : "error";
}

function lifecycleStatus(value: unknown): LlmLifecycleEvent["status"] {
  return value === "started" || value === "completed" || value === "failed" || value === "cancelled"
    ? value
    : "failed";
}

function lifecycleErrorCode(error: unknown, aborted?: boolean): string {
  return normalizeSdkErrorCode(error, aborted);
}

/**
 * Stable error codes for AI SDK failures, normalized from heterogeneous SDK
 * error shapes (NoSuchToolError, AbortError, API call timeouts, provider
 * errors). Used by audit/telemetry to classify failures consistently.
 */
export type SdkErrorCode = "cancelled" | "timeout" | "unknown_tool" | "provider_error" | "unknown";

export function normalizeSdkErrorCode(error: unknown, aborted?: boolean): SdkErrorCode {
  if (aborted) return "cancelled";
  if (NoSuchToolError.isInstance(error)) return "unknown_tool";
  if (isAbortError(error)) return "cancelled";
  if (isTimeoutError(error)) return "timeout";
  if (isProviderApiError(error)) return "provider_error";
  return "unknown";
}

export function isRecoverableSdkError(code: SdkErrorCode): boolean {
  return code === "unknown_tool";
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (/^abort/i.test(error.name)) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return false;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  if (/timeout/i.test(error.name)) return true;
  if (error && typeof error === "object") {
    const record = error as { isTimeout?: unknown; code?: unknown };
    if (record.isTimeout === true) return true;
    if (typeof record.code === "string" && /timeout/i.test(record.code)) return true;
  }
  return false;
}

function isProviderApiError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AI_APICallError") return true;
  if (error.name === "AI_HTTPError") return true;
  if (error && typeof error === "object" && "responseBody" in error) return true;
  return false;
}

function assignPurpose(target: LlmLifecycleEvent, value: unknown): void {
  if (
    value === "agent_turn" ||
    value === "isolated_skill" ||
    value === "compression" ||
    value === "prewarm" ||
    value === "structured_generation" ||
    value === "structured_repair" ||
    value === "asset_extract" ||
    value === "asset_prompt" ||
    value === "worker_text"
  ) {
    target.purpose = value;
  }
}

function assignOptionalFinishReason(target: LlmLifecycleEvent, value: unknown): void {
  if (
    value === "stop" ||
    value === "tool_call" ||
    value === "length" ||
    value === "content_filter" ||
    value === "error" ||
    value === "unknown"
  ) {
    target.finishReason = value as LlmFinishReason;
  } else if (value === null) {
    target.finishReason = null;
  }
}

function assignOptionalUsage(target: LlmLifecycleEvent, value: unknown): void {
  if (!isPlainRecord(value)) return;
  const promptTokens = normalizeNonNegativeNumber(value.promptTokens);
  const completionTokens = normalizeNonNegativeNumber(value.completionTokens);
  if (promptTokens === undefined || completionTokens === undefined) return;
  target.usage = {
    promptTokens,
    completionTokens,
    ...optionalNumberProp("cacheReadTokens", value.cacheReadTokens),
    ...optionalNumberProp("cacheWriteTokens", value.cacheWriteTokens),
  };
}

function assignOptionalPerformance(target: LlmLifecycleEvent, value: unknown): void {
  if (!isPlainRecord(value)) return;
  const performance: NonNullable<LlmLifecycleEvent["performance"]> = {};
  const stepDurationMs = normalizeNonNegativeNumber(value.stepDurationMs);
  const toolDurationMs = normalizeNonNegativeNumber(value.toolDurationMs);
  const timeToFirstOutputMs = normalizeNonNegativeNumber(value.timeToFirstOutputMs);
  if (stepDurationMs !== undefined) performance.stepDurationMs = stepDurationMs;
  if (toolDurationMs !== undefined) performance.toolDurationMs = toolDurationMs;
  if (timeToFirstOutputMs !== undefined) performance.timeToFirstOutputMs = timeToFirstOutputMs;
  if (Object.keys(performance).length > 0) target.performance = performance;
}

function optionalNumberProp(key: string, value: unknown): Record<string, number> {
  const normalized = normalizeNonNegativeNumber(value);
  return normalized === undefined ? {} : { [key]: normalized };
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, value);
}

export function withVisibleAnswerGuard(system: string): string {
  return system.includes(VISIBLE_ANSWER_SYSTEM_GUARD)
    ? system
    : `${system}\n\n${VISIBLE_ANSWER_SYSTEM_GUARD}`;
}

const TEXT_PROTOCOL_TOOL_FALLBACK = `

Text-only tool protocol: the provider could not accept native tool schemas. Execute the requested tool calls by emitting DSML and no prose around them. Use exactly this shape:
<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="TOOL_NAME"><｜｜DSML｜｜parameter name="STRING_PARAMETER" string="true">VALUE</｜｜DSML｜｜parameter><｜｜DSML｜｜parameter name="OBJECT_OR_ARRAY_PARAMETER" string="false">VALID_JSON</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>
Use one parameter element per parameter. Use string="true" for strings and string="false" for objects, arrays, booleans, and numbers. Use the exact tool name and parameter names from the available-tool schemas. Do not use Markdown fences or write a natural-language substitute for a tool call.`;

function withTextProtocolToolFallback(system: string, tools: LlmCallInput["tools"]): string {
  const schemas = tools
    .map((tool) => `${tool.name}: ${JSON.stringify(tool.parameters)}`)
    .join("\n");
  return withVisibleAnswerGuard(
    `${system}${TEXT_PROTOCOL_TOOL_FALLBACK}\n\nAvailable tool schemas:\n${schemas}`,
  );
}

function isMissingToolParserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /tool_choice=.*requires (?:--enable-auto-tool-choice|--tool-call-parser)|--tool-call-parser/i.test(
    message,
  );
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

/**
 * Cache usage: prefer the SDK's first-class `inputTokenDetails.cacheReadTokens`
 * (v7), fall back to legacy `cachedInputTokens` and provider metadata for the
 * long tail of OpenAI-compatible providers that only report cache hits through
 * raw wire fields.
 */
export function extractCacheUsage(
  usage:
    | {
        cachedInputTokens?: number;
        inputTokenDetails?: { cacheReadTokens?: number };
      }
    | undefined,
  metadata: unknown,
): { cacheReadTokens?: number; cacheWriteTokens?: number } {
  const fromMetadata = extractCacheUsageFromMetadata(metadata);
  return {
    cacheReadTokens:
      usage?.inputTokenDetails?.cacheReadTokens ??
      usage?.cachedInputTokens ??
      fromMetadata.cacheReadTokens,
    cacheWriteTokens: fromMetadata.cacheWriteTokens,
  };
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

type CoreProviderOptions = NonNullable<ModelMessage["providerOptions"]>;

type SdkReasoningEffort =
  | "provider-default"
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

const SDK_REASONING_EFFORTS = new Set<string>([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function skillEffortOptions(effort?: string) {
  if (!effort) return {};
  const anthropicBudget = anthropicThinkingBudget(effort);
  const reasoning = sdkReasoningEffort(effort);
  return {
    ...(reasoning ? { reasoning } : {}),
    providerOptions: {
      openai: { reasoningEffort: effort },
      ...(anthropicBudget
        ? { anthropic: { thinking: { type: "enabled" as const, budgetTokens: anthropicBudget } } }
        : {}),
    },
  };
}

function sdkReasoningEffort(effort: string): SdkReasoningEffort | null {
  return SDK_REASONING_EFFORTS.has(effort) ? (effort as SdkReasoningEffort) : null;
}

function anthropicThinkingBudget(effort: string): number | null {
  if (effort === "low") return 1024;
  if (effort === "medium") return 4096;
  if (effort === "high") return 8192;
  const parsed = Number(effort);
  return Number.isInteger(parsed) && parsed >= 1024 ? parsed : null;
}

/** Map internal messages to AI SDK ModelMessages, stripping internal flags. */
export function toModelMessages(messages: AgentMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") continue; // system is passed separately
    const reasoningPart = reasoningPartsForMessage(m);
    const providerOptions = providerOptionsForMessage(m, reasoningPart);
    const contentParts = modelContentParts(m.content);
    const fileParts = filePartsForMessage(m.files);

    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: [
          ...reasoningPart,
          ...contentParts,
          ...m.toolCalls.map((c) => ({
            type: "tool-call" as const,
            toolCallId: c.id,
            toolName: c.name,
            input: c.arguments,
          })),
        ] as any,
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
            output: toToolResultOutput(agentMessageText(m.content), toolMessageIsError(m)),
          },
        ],
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else if (m.role === "user") {
      out.push({
        role: "user",
        content:
          typeof m.content === "string" && fileParts.length === 0
            ? m.content
            : ([...contentParts, ...fileParts] as any),
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else {
      out.push({
        role: "assistant",
        content:
          reasoningPart.length > 0
            ? ([...reasoningPart, ...contentParts] as any)
            : typeof m.content === "string"
              ? m.content
              : contentParts,
        ...(providerOptions ? { providerOptions } : {}),
      });
    }
  }
  return out;
}

function modelContentParts(content: AgentMessage["content"]): Array<TextPart | ImagePart> {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return content.map((part) => {
    if (part.type === "text") return part;
    return { type: "image" as const, image: new URL(part.image_url.url) };
  });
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

/**
 * Reasoning replay in the v5 message shape: signatures and redacted payloads
 * ride on the reasoning part's `providerOptions.anthropic` instead of being
 * distinct part types.
 */
interface ReasoningReplayPart {
  type: "reasoning";
  text: string;
  providerOptions?: { anthropic: Record<string, string> };
}

function reasoningPartsForMessage(m: AgentMessage): ReasoningReplayPart[] {
  if (m.reasoningDetails && m.reasoningDetails.length > 0) {
    return m.reasoningDetails.map((detail): ReasoningReplayPart => {
      if (detail.type === "redacted") {
        return {
          type: "reasoning",
          text: "",
          providerOptions: { anthropic: { redactedData: detail.data } },
        };
      }
      const part: ReasoningReplayPart = { type: "reasoning", text: detail.text };
      if (detail.signature) {
        part.providerOptions = { anthropic: { signature: detail.signature } };
      }
      return part;
    });
  }
  return m.reasoning ? [{ type: "reasoning", text: m.reasoning }] : [];
}

/**
 * Normalize v5 result reasoning parts ({ type: "reasoning", text,
 * providerOptions.anthropic.{signature,redactedData} }) into the internal
 * AgentReasoningDetail contract used for provider-history replay.
 */
function normalizeReasoningDetails(details: unknown): AgentReasoningDetail[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const normalized: AgentReasoningDetail[] = [];
  for (const detail of details) {
    if (!detail || typeof detail !== "object") continue;
    const record = detail as Record<string, unknown>;
    const anthropic =
      record.providerOptions && typeof record.providerOptions === "object"
        ? ((record.providerOptions as Record<string, unknown>).anthropic as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const signature = typeof anthropic?.signature === "string" ? anthropic.signature : undefined;
    const redactedData =
      typeof anthropic?.redactedData === "string" ? anthropic.redactedData : undefined;
    if (redactedData !== undefined) {
      normalized.push({ type: "redacted", data: redactedData });
    } else if (typeof record.text === "string" && record.text) {
      normalized.push({
        type: "text",
        text: record.text,
        ...(signature ? { signature } : {}),
      });
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

export function filePartsForMessage(files: AgentMessageFile[] | undefined): ModelMessageFilePart[] {
  if (!Array.isArray(files) || files.length === 0) return [];
  const parts: ModelMessageFilePart[] = [];
  for (const file of files) {
    if (!file || typeof file.mediaType !== "string" || !file.mediaType.trim()) continue;
    const data = filePartData(file);
    if (!data) continue;
    parts.push({
      type: "file",
      mediaType: file.mediaType,
      data,
      ...(file.filename ? { filename: file.filename } : {}),
    });
  }
  return parts;
}

type ModelMessageFilePart = {
  type: "file";
  mediaType: string;
  data: Uint8Array | string | URL | Record<string, string>;
  filename?: string;
};

function filePartData(file: AgentMessageFile): ModelMessageFilePart["data"] | null {
  if (isProviderReference(file.providerReference)) return file.providerReference;
  if (file.data instanceof Uint8Array || typeof file.data === "string") return file.data;
  if (typeof file.url === "string" && file.url) {
    try {
      return new URL(file.url);
    } catch {
      return null;
    }
  }
  return null;
}

function isProviderReference(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length > 0 && entries.every(([key, ref]) => key.length > 0 && typeof ref === "string")
  );
}

/**
 * v5 tool results are typed: JSON payloads go out as `json` output (compatible
 * transports serialize them back to the same JSON string the v4 code sent),
 * everything else as plain text.
 */
export function toToolResultOutput(text: string, isError = false) {
  try {
    // JSON.parse returns `any`, which satisfies the SDK's JSONValue contract.
    return {
      type: isError ? ("error-json" as const) : ("json" as const),
      value: JSON.parse(text),
    };
  } catch {
    return { type: isError ? ("error-text" as const) : ("text" as const), value: text };
  }
}

function toolMessageIsError(message: AgentMessage): boolean {
  if (message.toolError !== undefined) return message.toolError;
  // Legacy transcripts predate the explicit flag. Their runtime used the same
  // top-level `error` discriminator, so infer only for that compatibility path.
  try {
    const parsed = JSON.parse(agentMessageText(message.content));
    return isPlainRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, "error");
  } catch {
    return false;
  }
}
