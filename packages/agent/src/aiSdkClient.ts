/**
 * `LlmClient` 的 Vercel AI SDK 实现：把内部消息格式转成 SDK 的 ModelMessages 发出去，
 * 再把 SDK 的结果归一化成 `LlmResponse`（文本、工具调用、用量、结束原因）。
 *
 * 数据通道：`AgentSession` / 宿主 `llm.ts` → 本模块 → provider SDK；生命周期摘要回到
 * `input.onLifecycleEvent`（审计用途，观察者抛错不影响调用）。
 * 支持 SDK 能接的任何 provider（OpenAI 兼容、Anthropic、DeepSeek、Kimi/Moonshot、OpenRouter…）。
 * 缓存标记映射成 Anthropic 的 `cacheControl` provider 选项；OpenAI 兼容的 provider 对稳定前缀
 * 自动缓存，标记在那里被忽略。
 * 边界：本模块不管超时与预算（`input.abortSignal` 由调用方给，预算在 `session.ts` / `llm.ts`），
 * 也不决定用哪个模型（`resolveModel` 由宿主注入）。Qwen 兼容分支见下方 `qwenCompatibilityOptions`；
 * 请求级恢复只处理 provider 明确拒绝：DSML 回退、余额降档与上下文输出预算降档；已流出数据不重放。
 * 处理顺序：消息映射（`toModelMessages`）→ 请求（`AiSdkClient.call` / `.stream`）→ 结果归一化
 * （工具入参、finishReason、用量、思考回放）→ 生命周期摘要（`createLlmLifecycleEmitter`）。
 */

import {
  APICallError,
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
import { createDsmlPreviewStream } from "./dsmlPreviewStream.js";
import { LlmExecutionError, isContextWindowRejection } from "./llmExecution.js";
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

// ── 客户端 ──────────────────────────────────────────────────────────────────

/**
 * AI SDK 之上的 `LlmClient`。`resolveModel` 由宿主注入，把 `LlmCallInput.model`（模型引用）
 * 解析成 SDK 的 `LanguageModel`；传 `undefined` 表示用宿主当前的默认模型。
 */
export class AiSdkClient implements LlmClient {
  constructor(private readonly resolveModel: (model?: string) => LanguageModel) {}

  /** 把序列化工具转成 SDK 的 tool 定义，入参 schema 经 `jsonSchema` 原样透传。 */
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

  /**
   * 一次性调用：等完整结果再返回，不发增量。
   *
   * 请求参数：`input.model` 交给 `resolveModel` 解析；`input.maxOutputTokens` 由调用方先夹好
   * （`clampOutputTokens`），这里直接传给 SDK；`input.abortSignal` 原样交给 SDK，取消即中断请求；
   * `stopWhen` 固定为 1 步，所以一次调用不会内部多轮。
   * 兼容分支：provider 报「不支持 `tool_choice` / 缺 `tool-call-parser`」这类错时，改用 DSML 文本协议
   * 重试一次；OpenRouter 报「余额只够 N 个 max_tokens」时按 N 降档重试一次（`creditAffordRetryTokens`）；
   * 上下文窗口拒绝按 provider 报告的输入计数降低输出，最多三次；其他错误直接抛并发 error 摘要。
   * 失败语义：这里不做错误分类，调用方按 `errorCodeForFinishReason` 处理 `finishReason`。
   */
  async call(input: LlmCallInput): Promise<LlmResponse> {
    const lifecycle = createLlmLifecycleEmitter(input);
    const tools = this.buildTools(input);
    const requestOptions = qwenCompatibilityOptions(input);
    const run = (textProtocolFallback = false, maxOutputTokensOverride?: number) => {
      const effectiveMaxOutputTokens = maxOutputTokensOverride ?? requestOptions.maxOutputTokens;
      return generateText({
        model: this.resolveModel(input.model),
        instructions: textProtocolFallback
          ? withTextProtocolToolFallback(input.system, input.tools)
          : requestOptions.instructions,
        messages: toModelMessages(input.messages),
        // 文本协议下工具说明已写进 instructions；再把 tools 发给网关会让 Qwen 模板改走原生格式，
        // 输出被网关吞掉，正文只剩空白。
        ...(input.tools.length > 0 && !textProtocolFallback && !requestOptions.toolChoice
          ? { tools }
          : {}),
        ...(textProtocolFallback || requestOptions.toolChoice
          ? { toolChoice: "none" as const }
          : {}),
        ...skillEffortOptions(input.effort),
        ...(requestOptions.providerOptions
          ? { providerOptions: requestOptions.providerOptions }
          : {}),
        ...(effectiveMaxOutputTokens !== undefined
          ? { maxOutputTokens: effectiveMaxOutputTokens }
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
    };
    try {
      const result = await runWithRequestRecovery(input, requestOptions.maxOutputTokens, run);

      const toolCalls: ToolCall[] = result.toolCalls.map((c) => ({
        id: c.toolCallId,
        name: c.toolName,
        arguments: normalizeToolCallArguments(c.input),
      }));
      for (const call of toolCalls) lifecycle.emitToolSummary(call);
      const normalized = normalizeTextProtocolToolCalls(result.text, toolCalls, input.tools);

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
   * 流式调用：文本与思考增量经 handlers 实时回调，结束时仍返回完整 `LlmResponse`。
   *
   * 事件顺序：`call_start` → 每个增量一次 `onTextDelta` / `onReasoningDelta` → `call_end`；
   * 失败发 `error`，被取消时 `onAbort` 发 `error(cancelled)`。与 `call` 同一套请求参数与
   * DSML、余额和上下文拒绝共用参数恢复；任何正文、推理或工具增量之后禁止重放。回调文本经过过滤：
   * 思考块与 DSML 工具协议在过滤器里就被拦下，所以 UI 不会看到中间协议文本。
   */
  async stream(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse> {
    const lifecycle = createLlmLifecycleEmitter(input);
    const tools = this.buildTools(input);
    const requestOptions = qwenCompatibilityOptions(input);
    const run = (textProtocolFallback = false, maxOutputTokensOverride?: number) => {
      const effectiveMaxOutputTokens = maxOutputTokensOverride ?? requestOptions.maxOutputTokens;
      return streamText({
        model: this.resolveModel(input.model),
        instructions: textProtocolFallback
          ? withTextProtocolToolFallback(input.system, input.tools)
          : requestOptions.instructions,
        messages: toModelMessages(input.messages),
        // 文本协议下工具说明已写进 instructions；再把 tools 发给网关会让 Qwen 模板改走原生格式，
        // 输出被网关吞掉，正文只剩空白。
        ...(input.tools.length > 0 && !textProtocolFallback && !requestOptions.toolChoice
          ? { tools }
          : {}),
        ...(textProtocolFallback || requestOptions.toolChoice
          ? { toolChoice: "none" as const }
          : {}),
        ...skillEffortOptions(input.effort),
        ...(requestOptions.providerOptions
          ? { providerOptions: requestOptions.providerOptions }
          : {}),
        ...(effectiveMaxOutputTokens !== undefined
          ? { maxOutputTokens: effectiveMaxOutputTokens }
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
    };
    let hasStreamOutput = false;
    const consume = async (result: ReturnType<typeof run>): Promise<LlmResponse> => {
      let streamedText = "";
      const toolCalls: ToolCall[] = [];
      const previewNotify = (callback: () => void) => {
        try {
          callback();
        } catch {
          /* 预览观察者不能中止模型。 */
        }
      };
      const protocolPreview = handlers.onToolInputDelta
        ? createDsmlPreviewStream({
            onToolInputStart: (event) => previewNotify(() => handlers.onToolInputStart?.(event)),
            onToolInputDelta: (event) => previewNotify(() => handlers.onToolInputDelta?.(event)),
          })
        : null;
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
        if (
          part.type === "text-delta" ||
          part.type === "reasoning-delta" ||
          part.type === "tool-call" ||
          part.type === "tool-input-start" ||
          part.type === "tool-input-delta"
        ) {
          hasStreamOutput = true;
          // DSML 和内联推理会被正文过滤器暂存；在过滤前报告活动，长工具参数才不会被误判卡住。
          handlers.onActivity?.();
        }
        if (part.type === "text-delta") {
          streamedText += part.text;
          protocolPreview?.feed(part.text);
          textDeltaFilter.push(part.text);
        } else if (part.type === "reasoning-delta") {
          handlers.onReasoningDelta?.(part.text);
        } else if (part.type === "tool-input-start") {
          previewNotify(() => handlers.onToolInputStart?.({ id: part.id, name: part.toolName }));
        } else if (part.type === "tool-input-delta") {
          previewNotify(() => handlers.onToolInputDelta?.({ id: part.id, delta: part.delta }));
        } else if (part.type === "tool-call") {
          const call = {
            id: part.toolCallId,
            name: part.toolName,
            arguments: normalizeToolCallArguments(part.input),
          };
          toolCalls.push(call);
          lifecycle.emitToolSummary(call);
        } else if (part.type === "error") {
          // 模型调了当前（策略过滤后的）工具集之外的工具，不能因此废掉整轮：把它当成一次工具调用回放，
          // 工具层会给出可恢复的 `unknown_tool` 结果，模型下一轮自己改。
          const recoverableTool = recoverableToolNameFromError(part.error);
          if (recoverableTool) {
            hasStreamOutput = true;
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
      const normalized = normalizeTextProtocolToolCalls(finalText, toolCalls, input.tools);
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
      return await runWithRequestRecovery(
        input,
        requestOptions.maxOutputTokens,
        (textProtocolFallback, maxOutputTokens) =>
          consume(run(textProtocolFallback, maxOutputTokens)),
        () => hasStreamOutput,
      );
    } catch (error) {
      lifecycle.emitError(error);
      throw error;
    }
  }
}

// ── Qwen 文本协议兼容 ────────────────────────────────────────────────────────────

/**
 * 本地 Qwen/vLLM 的文本工具协议标记。`<｜｜DSML｜｜…>` 是 Qwen 的 DSML 全角分隔符
 * （U+FF5C），不是普通的 `|`，写错一个字符就匹配不上。
 */
const DSML_TOOL_CALLS_START = "<｜｜DSML｜｜tool_calls>";
const DSML_TOOL_CALLS_END = "</｜｜DSML｜｜tool_calls>";
/** 追加到 system 末尾的输出约束：模型有时把思考过程混进正文，这里明确禁掉。 */
const VISIBLE_ANSWER_SYSTEM_GUARD =
  "Visible output contract: never include hidden reasoning, chain-of-thought, draft notes, self-checks, or <think>...</think> blocks in the visible answer. Return only the final requested content.";
/** 走文本协议时附在 system 里的协议说明，含工具名、字符串/非字符串参数的区分写法与格式示例。 */
const QWEN_TEXT_TOOL_PROTOCOL =
  'Qwen compatibility contract: this endpoint does not support native automatic tool choice. When a tool is needed, emit only the textual DSML tool protocol below; do not emit a native tool-call wrapper, Markdown, or explanatory text. Use the exact tool name and JSON-compatible parameter values. For string values set string="true"; for objects, arrays, numbers, booleans, and null set string="false". A no-argument tool uses an empty invoke element. Format: <｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="tool_name"><｜｜DSML｜｜parameter name="field" string="false">JSON_VALUE</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>. If no tool is needed, answer normally while following the requested output schema.';
// 必须跟随本地 Qwen 服务实际的 --max-model-len（当前 262144，即 256k）。
// 保留调用方更大的预算意图，但不发一个服务端必然拒绝的请求。
const QWEN_MAX_OUTPUT_TOKENS = 262144;
/** 进程内递增的调用序号，和时间戳一起拼出唯一的 `callId`（同一毫秒内的并发调用靠它区分）。 */
let lifecycleCallCounter = 0;

/**
 * 归一化一次请求的 Qwen 兼容选项，返回最终要发的 `instructions` 与请求参数。
 *
 * 非 Qwen 模型只做一件事：在 system 末尾追加可见输出约束（`withVisibleAnswerGuard`），
 * 其余参数原样透传。
 *
 * Qwen 模型额外做三件事：
 * 1. `enable_thinking: false`——显式关掉本地模型的思考输出（正文里混进推理的兜底见
 *    `VISIBLE_ANSWER_SYSTEM_GUARD` 与 `stripInlineReasoningBlocks`）；
 * 2. 未开原生工具（`MUVKA_QWEN_NATIVE_TOOLS !== "true"`）时，把工具 schema 与 DSML 协议
 *    拼进 system 并把 `toolChoice` 设为 `none`，让模型只能走文本协议；开了原生工具则改为
 *    `parallel_tool_calls: false`；
 * 3. 输出上限：请求值缺失或 ≥ 262144 时不传 `maxOutputTokens`，让 vLLM 按实际 prompt 长度
 *    自己算剩余输出预算；小于该上限的值原样传给服务端。
 */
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
  const qwenOptions = {
    ...(input.providerOptions?.openaiCompatible ?? {}),
    chat_template_kwargs: { enable_thinking: false },
    ...(useNativeTools ? { parallel_tool_calls: false } : {}),
  };
  // `@ai-sdk/openai-compatible` 只把「非标准字段」从以 provider 名（驼峰）命名的键透传进请求体，
  // `openaiCompatible` 键下的 `chat_template_kwargs` 会被丢掉，思考就关不掉；所以同样的选项也挂到驼峰 provider 键下。
  const providerKey = providerOptionsKeyFromModel(input.model);
  const providerOptions = {
    ...(input.providerOptions ?? {}),
    openaiCompatible: qwenOptions,
    ...(providerKey && providerKey !== "openaiCompatible"
      ? { [providerKey]: { ...(input.providerOptions?.[providerKey] ?? {}), ...qwenOptions } }
      : {}),
  } satisfies NonNullable<LlmCallInput["providerOptions"]>;

  // 把整个上下文上限当 max_tokens 发出去，prompt 本身就没地方放了。
  // 调用方预算过大时干脆不传这个字段，让 vLLM 按实际 prompt 长度算剩余输出预算。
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

/** `provider::model` 的 provider 部分转驼峰，与 AI SDK 解析 providerOptions 的键一致；没有前缀返回 undefined。 */
function providerOptionsKeyFromModel(model?: string): string | undefined {
  const separator = model?.indexOf("::") ?? -1;
  if (!model || separator <= 0) return undefined;
  return model.slice(0, separator).replace(/[_-]([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Qwen 判定只认模型名里有没有 `qwen`（大小写不敏感），与 provider 无关。 */
function isQwenModel(model?: string): boolean {
  return typeof model === "string" && /qwen/i.test(model);
}

/**
 * 本地 Qwen 是否支持原生工具调用：只有环境变量 `MUVKA_QWEN_NATIVE_TOOLS` 显式为 `true`
 * 才算开，默认走 DSML 文本协议。
 */
function qwenNativeToolsEnabled(): boolean {
  return typeof process !== "undefined" && process.env.MUVKA_QWEN_NATIVE_TOOLS === "true";
}

// ── 生命周期摘要 ─────────────────────────────────────────────────────────────────

/** 调用点只需给 `kind` 与 `status`，其余字段由发射器补齐。 */
type LlmLifecycleDraft = Partial<LlmLifecycleEvent> & Pick<LlmLifecycleEvent, "kind" | "status">;

/**
 * 为一次调用建生命周期事件发射器，事件经 `input.onLifecycleEvent` 送回宿主做审计。
 *
 * 事件顺序：`call_start`(started) → `step_start`(started) → `step_end`(completed) → `call_end`(completed)；
 * 出错走 `error`(failed)，被 `input.abortSignal` 取消走 `error`(cancelled)。结束类事件
 * （`call_end` / `error`）最多发一次：后续重复调用直接丢弃，避免重试或取消路径发出两条终态。
 *
 * `tool_start` 与 `tool_end` 在同一时刻成对发出——SDK 不回报工具真正的执行时机，这里只是把
 * 「模型要求调用某工具」记进审计；真实工具耗时见 session 层的 `tool_result` 事件。
 *
 * 事件只带计数与标识，不带 prompt/输出正文（`sanitizeLifecycleEvent` 负责过滤）。
 * 观察者抛错一律吞掉：审计不能影响模型执行。
 */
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
      // 生命周期审计只是观察者，绝不能改变模型执行。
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

/**
 * 把任意对象洗成一条合法生命周期事件：字段类型不对就丢掉或换成默认值，绝不让原始 payload 透传。
 *
 * 白名单式赋值：只有这里显式搬过去的字段才会进入审计记录，所以 `inputMessages`、`outputText`、
 * `reasoning`、`toolArguments` 这类带正文的字段自然被丢掉（回归用例见 `aiSdkClient.test.ts`）。
 * 非法输入（非对象、kind/status 不认识）返回 null 或退化成 `error`，调用方不必再校验。
 */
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

/** 认不出的 kind 退化成 `error`：宁可记成一条错误，也不要丢掉这条记录。 */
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

/** 认不出的 status 退化成 `failed`，与 kind 的兜底同理。 */
function lifecycleStatus(value: unknown): LlmLifecycleEvent["status"] {
  return value === "started" || value === "completed" || value === "failed" || value === "cancelled"
    ? value
    : "failed";
}

/** 错误码走 SDK 错误的归一化口径，保证审计里的码与上层重试分类一致。 */
function lifecycleErrorCode(error: unknown, aborted?: boolean): string {
  return normalizeSdkErrorCode(error, aborted);
}

// ── SDK 错误归一化 ──────────────────────────────────────────────────────────────

/** AI SDK 失败的稳定错误码，用于审计与遥测分类。 */
export type SdkErrorCode =
  | "cancelled"
  | "timeout"
  | "unknown_tool"
  | "provider_error"
  | "unknown"
  | "incomplete";

/**
 * 把 SDK 五花八门的错误归一成稳定码，供审计与遥测分类。
 *
 * 判定顺序固定：先看调用方是否已取消（最权威），再依次认 `NoSuchToolError`、AbortError、
 * 超时、provider API 错误，都不认识就是 `unknown`。这里只看错误的 name/标记字段，不解析 message。
 */
export function normalizeSdkErrorCode(error: unknown, aborted?: boolean): SdkErrorCode {
  if (aborted) return "cancelled";
  if (error instanceof LlmExecutionError && error.code === "incomplete") return "incomplete";
  if (NoSuchToolError.isInstance(error)) return "unknown_tool";
  if (isAbortError(error)) return "cancelled";
  if (isTimeoutError(error)) return "timeout";
  if (isProviderApiError(error)) return "provider_error";
  return "unknown";
}

/** 只有 `unknown_tool` 是可以就地恢复的（模型调了当前不可见的工具，回一条结果让它下一轮改）。 */
export function isRecoverableSdkError(code: SdkErrorCode): boolean {
  return code === "unknown_tool";
}

/** 各 provider 的取消错误形状不一，按 name 前缀与 `DOMException` 一起认。 */
function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (/^abort/i.test(error.name)) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return false;
}

/** 超时错误同样没有统一形状：认 name、认 `isTimeout` 标记、也认错误 code 里的 `timeout`。 */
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

/** provider 侧 API 错误：认 SDK 的两个错误类名，兼容性上再看有没有 `responseBody`（HTTP 响应体的标志）。 */
function isProviderApiError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AI_APICallError") return true;
  if (error.name === "AI_HTTPError") return true;
  if (error && typeof error === "object" && "responseBody" in error) return true;
  return false;
}

/** 只接受已知用途枚举，其余丢弃（防止宿主塞进来的任意字符串进审计）。 */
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

/** `finishReason` 只在已知枚举内赋值；显式 `null` 也保留（区分「未知」与「没结束原因」）。 */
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

/** 用量要求 prompt 与 completion 两个数都在才记；缺一个就整条丢弃，避免半张用量表进审计。 */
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

/** 三个耗时字段都是 ms，各自独立可缺；一个都没有就不建 `performance` 对象。 */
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

/** 值有效才写进对象；调用方用 `Object.keys` 判空，所以不能塞 `undefined`。 */
function optionalNumberProp(key: string, value: unknown): Record<string, number> {
  const normalized = normalizeNonNegativeNumber(value);
  return normalized === undefined ? {} : { [key]: normalized };
}

/** 负数、`NaN`、`Infinity` 一律当无效值返回 `undefined`；0 是合法值。 */
function normalizeNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, value);
}

/** 给 system 追加可见输出约束；已含该句就原样返回，避免重试时重复追加。 */
export function withVisibleAnswerGuard(system: string): string {
  return system.includes(VISIBLE_ANSWER_SYSTEM_GUARD)
    ? system
    : `${system}\n\n${VISIBLE_ANSWER_SYSTEM_GUARD}`;
}

const TEXT_PROTOCOL_TOOL_FALLBACK = `

Text-only tool protocol: the provider could not accept native tool schemas. Execute the requested tool calls by emitting DSML and no prose around them. Use exactly this shape:
<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="TOOL_NAME"><｜｜DSML｜｜parameter name="STRING_PARAMETER" string="true">VALUE</｜｜DSML｜｜parameter><｜｜DSML｜｜parameter name="OBJECT_OR_ARRAY_PARAMETER" string="false">VALID_JSON</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>
Use one parameter element per parameter. Use string="true" for strings and string="false" for objects, arrays, booleans, and numbers. Use the exact tool name and parameter names from the available-tool schemas. Do not use Markdown fences or write a natural-language substitute for a tool call.`;

/** 文本协议兜底：原生工具 schema 被拒时，把工具 schema 与 DSML 协议拼进 system 再试一次。 */
function withTextProtocolToolFallback(system: string, tools: LlmCallInput["tools"]): string {
  const schemas = tools
    .map((tool) => `${tool.name}: ${JSON.stringify(tool.parameters)}`)
    .join("\n");
  return withVisibleAnswerGuard(
    `${system}${TEXT_PROTOCOL_TOOL_FALLBACK}\n\nAvailable tool schemas:\n${schemas}`,
  );
}

/**
 * 是否属于「服务端没开工具解析」的错误：本地 vLLM 在收到 tool_choice 却没配
 * `--tool-call-parser` 时会这样报错。命中才值得退回文本协议重试一次。
 */
function isMissingToolParserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /tool_choice=.*requires (?:--enable-auto-tool-choice|--tool-call-parser)|--tool-call-parser/i.test(
    message,
  );
}

/**
 * 从「余额不足以支付请求的 max_tokens」类报错里解析可负担的输出上限（token 数）。
 *
 * OpenRouter 余额不足时返回 402，message 形如 “This request requires more credits, or fewer
 * max_tokens. You requested up to 65536 tokens, but can only afford 59636. …”。可负担数量
 * 只出现在报错文本里，没有结构化字段，只能保守解析：命中返回正整数，其余 provider 或文案
 * 漂移返回 null（调用方按普通失败处理）。这不是失败分类——分类仍按错误码（D-022）；这里只是
 * 把 provider 主动给出的重试参数捞出来。
 */
export function affordableOutputTokensFromError(message: string): number | null {
  const match = /can only afford (\d+)/i.exec(message);
  if (!match) return null;
  const tokens = Number(match[1]);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

/**
 * 余额不足时的降档决策：报错给出了可负担上限、且本次请求的上限比它大时，返回降档后的
 * `max_tokens`（原样用 provider 给的数量——它就是按这次请求的 prompt 算出来的）；否则返回
 * null（不重试）。请求上限已经在可负担范围内时不重试：报错另有原因，原参重试只会重复失败。
 */
function creditAffordRetryTokens(
  error: unknown,
  currentMaxOutputTokens: number | undefined,
): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const affordable = affordableOutputTokensFromError(message);
  if (affordable === null) return null;
  if (currentMaxOutputTokens !== undefined && currentMaxOutputTokens <= affordable) return null;
  return affordable;
}

// provider 的下界计数可能每次只多算到阈值后的第一个 token，有限减半避免逐 token 重试。
const MAX_CONTEXT_WINDOW_RECOVERIES = 3;
// 为 provider 模板与边界计数留余量；精确剩余不足此值时仍允许至少一个输出 token。
const CONTEXT_WINDOW_TOKEN_MARGIN = 1024;

/**
 * 一次容量拒绝的判定结果：能降档重试（`retry`），或必须换输入的稳定失败（`exhausted`）。
 * `null` 表示不是可识别的容量拒绝，调用方按原错误处理。`requestedOutput` 是这次实际发出去的输出预算，
 * 只用于窗口公式判据（报告输入 + 报告输出 = 窗口 + 1）。
 */
type ContextWindowDecision =
  | {
      kind: "retry";
      window: number;
      reportedInput: number;
      requestedOutput: number;
      maxOutputTokens: number;
    }
  | { kind: "exhausted"; window: number; reportedInput: number };

/**
 * 容量失败的稳定原因：带可核实数字与可执行动作，替代「去把输入拆小」这类调用方无法执行的说法。
 *
 * `recoveries` 是已经花掉的重试次数，写进文案让它与任务中心的 `will not retry (n/m)` 对得上；
 * 窗口与报告输入都来自 provider 原文，不改写成估算值。`windowFull` 说明这次请求连一个输出 token
 * 都没有空间，成因是输入本身。
 *
 * 有的 provider 只回一句「超上下文了」，不报任何数字（见 `isContextWindowRejection`）：
 * 这时 `uncounted` 为真，文案改成不承诺具体窗口，但仍必须落成 `deterministic_input_error`——
 * 否则它会退化成 `provider_error`，界面提示「换一个模型」，而真正要做的是把输入缩小。
 */
function contextWindowFailure(
  error: unknown,
  details: {
    window?: number;
    reportedInput?: number;
    recoveries: number;
    windowFull?: boolean;
    uncounted?: boolean;
  },
): never {
  const { recoveries } = details;
  const cause =
    details.uncounted || details.window === undefined || details.reportedInput === undefined
      ? "The provider rejected this request because it exceeds the model's token context limit, and reported no window or input count."
      : details.windowFull
        ? `The request needs the whole ${details.window}-token context window for its input: the provider reports at least ${details.reportedInput} input tokens, leaving no room for output.`
        : `The model rejected this request because the ${details.window}-token context window cannot hold it: the provider reports at least ${details.reportedInput} input tokens, and the requested output budget fills the rest.`;
  const failure = new LlmExecutionError(
    "deterministic_input_error",
    `${cause} Reducing the output budget cannot fix this, so it was not retried again (${recoveries}/${MAX_CONTEXT_WINDOW_RECOVERIES} recoveries used) and nothing was saved. Set a smaller per-call output limit for this model in Settings → Model Connections, or shorten the source before generating again.`,
    { retry: false, maxRetries: 0, nextAction: "split_input" },
  );
  failure.cause = error;
  throw failure;
}

/**
 * 从 HTTP 400 的上下文拒绝中恢复输出预算，不估算或裁剪用户输入。
 *
 * 输入计数只能在 provider 文案中取得；未知文案/非法数字不猜，沿用原始失败。
 * 报告输入小于窗口且还有可降的输出预算时返回 `retry`；报告输入已占满窗口、或没有可降预算时返回
 * `exhausted`（换输入是唯一出路）；`null` 表示不是能识别的容量拒绝。
 * 报告计数是否由窗口派生，另由 {@link windowDerivedInputReport} 判定。
 */
function contextWindowRetryTokens(
  error: unknown,
  currentMaxOutputTokens: number | undefined,
): ContextWindowDecision | null {
  if (!APICallError.isInstance(error) || error.statusCode !== 400) return null;
  const windowMatch = /maximum context length is (\d+) tokens/i.exec(error.message);
  const inputMatch =
    /prompt contains (at least )?(\d+) input tokens/i.exec(error.message) ??
    /(?:request has |\()(\d+) (?:input tokens|in (?:the )?messages)/i.exec(error.message);
  if (!windowMatch || !inputMatch) return null;
  const contextWindow = Number(windowMatch[1]);
  const lowerBound = inputMatch.length === 3;
  const inputTokens = Number(inputMatch[lowerBound ? 2 : 1]);
  if (
    !Number.isSafeInteger(contextWindow) ||
    contextWindow <= 0 ||
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 0
  )
    return null;
  const reportedOutput = /requested (\d+) output tokens/i.exec(error.message);
  const parsedOutput = reportedOutput ? Number(reportedOutput[1]) : undefined;
  // 报告输入已经占满窗口：连一个输出 token 都放不下，换输入是唯一出路。
  if (inputTokens >= contextWindow) {
    return { kind: "exhausted", window: contextWindow, reportedInput: inputTokens };
  }
  const reportedLowerBound =
    parsedOutput !== undefined && Number.isSafeInteger(parsedOutput) && parsedOutput > 0
      ? parsedOutput
      : undefined;
  const current = currentMaxOutputTokens ?? reportedLowerBound;
  // 没有有效输出预算可降，说明输入本身已经占满窗口：换输入是唯一出路。
  if (current === undefined) {
    return { kind: "exhausted", window: contextWindow, reportedInput: inputTokens };
  }
  const remaining = contextWindow - inputTokens;
  const available = Math.max(1, remaining - CONTEXT_WINDOW_TOKEN_MARGIN);
  // 报告计数是下界时额外最多取当前输出的一半，避免逐 token 逼近；精确计数直接用窗口剩余。
  const next = Math.min(available, lowerBound ? Math.floor(current / 2) : current);
  if (next > 0 && next < current) {
    return {
      kind: "retry",
      window: contextWindow,
      reportedInput: inputTokens,
      requestedOutput: current,
      maxOutputTokens: next,
    };
  }
  return { kind: "exhausted", window: contextWindow, reportedInput: inputTokens };
}

/**
 * 这次拒绝的「报告输入 + 报告输出」是否正好等于窗口加一。
 *
 * 相等说明这个输入计数是 provider 用窗口算出来塞进文案的，不是真实计量；真实输入恰好差 1 token
 * 时也会命中一次，所以判据要求同一次调用里**连续两次**命中——被拒绝后输入没有变化，公式值只随
 * 降档上升，两次都精确落在窗口上只可能是报告值由窗口派生，降档不可能改变结果。
 */
function windowDerivedInputReport(decision: ContextWindowDecision): boolean {
  if (decision.kind !== "retry") return false;
  return decision.reportedInput + decision.requestedOutput === decision.window + 1;
}

/**
 * 三类明确拒绝共用一次调用的恢复状态，协议回退不能重置已经降过的输出预算。
 * 上下文最多三次，余额和协议各一次；取消或任何流式产出之后原错终止，避免重复正文/工具。
 */
async function runWithRequestRecovery<T>(
  input: LlmCallInput,
  initialMaxOutputTokens: number | undefined,
  run: (textProtocolFallback: boolean, maxOutputTokens: number | undefined) => Promise<T>,
  hasOutput: () => boolean = () => false,
): Promise<T> {
  let maxOutputTokens = initialMaxOutputTokens;
  let contextRecoveries = 0;
  let creditRecovered = false;
  let textProtocolFallback = false;
  // 上一次容量拒绝是否命中窗口公式：真实计数不会连续两次精确落在窗口边界上。
  let lastReportWasDerived = false;
  for (;;) {
    try {
      return await run(textProtocolFallback, maxOutputTokens);
    } catch (error) {
      if (input.abortSignal?.aborted || hasOutput()) throw error;
      const contextDecision = contextWindowRetryTokens(error, maxOutputTokens);
      if (contextDecision?.kind === "exhausted") {
        // 报告输入已占满窗口，或没有可降的输出预算：降档不改变输入，重放只会重复被拒。
        contextWindowFailure(error, {
          window: contextDecision.window,
          reportedInput: contextDecision.reportedInput,
          recoveries: contextRecoveries,
          windowFull: contextDecision.window - contextDecision.reportedInput <= 0,
        });
      }
      if (contextDecision !== null) {
        const reportWasDerived = windowDerivedInputReport(contextDecision);
        // 连续两次都等于「窗口 + 1」：这个数字由窗口算出，降档不改变输入，只会重复被拒。
        if (lastReportWasDerived && reportWasDerived) {
          contextWindowFailure(error, {
            window: contextDecision.window,
            reportedInput: contextDecision.reportedInput,
            recoveries: contextRecoveries,
            windowFull: false,
          });
        }
        lastReportWasDerived = reportWasDerived;
      }
      if (contextDecision !== null && contextRecoveries < MAX_CONTEXT_WINDOW_RECOVERIES) {
        maxOutputTokens = contextDecision.maxOutputTokens;
        contextRecoveries += 1;
        continue;
      }
      if (contextDecision !== null) {
        // 恢复次数已用完：报告计数是唯一证据，带数字交给调用方决定是否换输入。
        contextWindowFailure(error, {
          window: contextDecision.window,
          reportedInput: contextDecision.reportedInput,
          recoveries: contextRecoveries,
          windowFull: contextDecision.window - contextDecision.reportedInput <= 0,
        });
      }
      const affordRetry = creditAffordRetryTokens(error, maxOutputTokens);
      if (affordRetry !== null && !creditRecovered) {
        maxOutputTokens = affordRetry;
        creditRecovered = true;
        continue;
      }
      if (!textProtocolFallback && input.tools.length > 0 && isMissingToolParserError(error)) {
        textProtocolFallback = true;
        continue;
      }
      // 不报数字的容量拒绝：降输出预算与重试都不会改变输入，直接落成容量失败。
      // 放在最后，让带数字的、能降档恢复的路径先跑完，也避免抢走余额与协议回退的判定。
      // 必须要求「原文里确实一个字面数字都没有」：带数字但计数不可用（0、越界、缺输入计数）
      // 的拒绝归现有分类处理，不能借这条兜底改写它们。
      if (
        isContextWindowRejection(error) &&
        !/\d/.test(error instanceof Error ? error.message : "")
      ) {
        contextWindowFailure(error, { recoveries: contextRecoveries, uncounted: true });
      }
      throw error;
    }
  }
}

/**
 * 从正文文本里抽出 DSML 工具调用，返回「可见文本 + 工具调用」。
 *
 * 只在纯文本协议下才有内容：原生工具调用走 SDK 的 `tool-call` part，正文里不会出现 DSML。
 * 已有 SDK 原生工具调用时，文本里解析出的调用被丢弃（`existingToolCalls.length > 0 ? existingToolCalls : parsed`），
 * 因为两者同时出现说明模型把同一次调用写了两遍。可见文本不含 DSML 块，但保留块前后的说明文字。
 */
export function normalizeTextProtocolToolCalls(
  text: string,
  existingToolCalls: ToolCall[],
  tools: LlmCallInput["tools"] = [],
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
    parsed.push(...parseTextProtocolToolCalls(block, blockIndex, tools));
    blockIndex += 1;
    cursor = end + DSML_TOOL_CALLS_END.length;
  }

  return {
    text: visibleText.trim(),
    toolCalls: existingToolCalls.length > 0 ? existingToolCalls : parsed,
  };
}

/** 去掉正文里的思考块（`think` 标签，含未闭合的尾巴），用于非流式结果。 */
export function stripInlineReasoningBlocks(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<think\b[^>]*>[\s\S]*$/i, "")
    .trim();
}

// ── 增量过滤器与文本解析 ─────────────────────────────────────────────────────────────

/**
 * 流式增量过滤器：把「思考块 + 可见正文」的增量流拆成两路回调。
 *
 * 标签被切在两个增量之间时（`<thi` + `nk>`），末尾 `needle.length - 1` 个字符就先不发，
 * 等下一个增量到了再判定，可见文本因此比原始流晚几个字符出现。
 * 流结束时必须调 `flush()` 放出扣住的尾巴；若尾巴正好是被截断的思考开标签，
 * 则整段丢弃——不能把半截标记当正文显示给用户。
 */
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

/**
 * 流式增量过滤器：一旦出现 DSML 起始标记，之后的所有文本（含整个工具协议块）都不再回调。
 *
 * 同样为识别跨增量的标记扣住尾部 `marker.length - 1` 个字符。标记之后不会再有可见正文
 * （协议约定工具调用写在正文之后），所以整段压掉比冒险漏出半截协议更安全。
 */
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

/** 解析一个 DSML 工具块里的所有 `invoke`；调用 id 由块序号与调用序号拼出来（DSML 本身不带 id）。 */
function parseTextProtocolToolCalls(
  block: string,
  blockIndex: number,
  tools: LlmCallInput["tools"],
): ToolCall[] {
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
      arguments: coerceArgumentsToSchema(
        parseTextProtocolArguments(body),
        tools.find((tool) => tool.name === name)?.parameters,
      ),
    });
    callIndex += 1;
  }
  return calls;
}

/**
 * 解析 invoke 体内的 `parameter` 元素。
 *
 * `string="false"` 的参数按 JSON 解析（对象、数组、数字、布尔、null），其余一律当字符串原样取用：
 * 模型偶尔漏写 `string` 属性，此时按字符串处理——对工具入参校验来说，字符串比乱猜的 JSON 更好定位问题。
 * 一个参数都没解析出来时退回 `normalizeToolCallArguments`，处理模型把整个 JSON 塞进 invoke 体的写法。
 */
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

/**
 * 按工具参数的 JSON Schema 纠正本地模型常见的 DSML 手误：
 * 对象 / 数组参数被写成 `string="true"` 的 JSON 文本（如 `query` 传了 `"{\"kind\":\"x\"}"`）、
 * 字符串参数被多包了一层引号（`"novels"`）。只在 schema 明确要求对象 / 数组 / 字符串时才改，
 * 其余一律原样交给工具层校验；解析不了就保持原值。
 */
function coerceArgumentsToSchema(
  args: Record<string, unknown>,
  schema: unknown,
): Record<string, unknown> {
  const properties =
    isPlainRecord(schema) && isPlainRecord(schema.properties) ? schema.properties : null;
  if (!properties) return args;
  const coerced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key];
    const type = isPlainRecord(property) ? property.type : undefined;
    if (typeof value !== "string") {
      coerced[key] = value;
      continue;
    }
    if (type === "object" || type === "array") {
      const parsed = parseProtocolJsonValue(value.trim());
      // 对象参数写成 null 等价于没传：丢掉，让可选参数走默认值。
      if (parsed !== null) coerced[key] = typeof parsed === "string" ? value : parsed;
    } else if (type === "string" && /^".*"$/s.test(value.trim())) {
      const parsed = parseProtocolJsonValue(value.trim());
      coerced[key] = typeof parsed === "string" ? parsed : value;
    } else {
      coerced[key] = value;
    }
  }
  return coerced;
}

/** JSON 解析失败就把原文当字符串返回；协议参数里出现裸字符串是常见的模型手误。 */
function parseProtocolJsonValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * 把工具调用的原始入参归一成对象：对象直接用，字符串先剥 ```json 围栏再解析，
 * 解析不出对象就去正文里找第一个完整 JSON 对象。
 * 一切都失败时返回空对象——工具层拿到空参会给出「缺参数」错误结果，比抛异常更容易让模型自己纠正。
 */
export function normalizeToolCallArguments(value: unknown): Record<string, unknown> {
  const object = parseToolCallArgumentObject(value);
  return object ? unwrapToolCallArguments(object) : {};
}

/** 把字符串形式的入参解析成对象；解析不出来返回 null。 */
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

/** 去掉 Markdown 代码围栏（``` 或 ```json）；没有围栏时返回去除首尾空白后的原文。 */
function stripJsonCodeFence(value: string): string {
  const match = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (match?.[1] ?? value).trim();
}

/** JSON 解析且结果必须是对象（数组与基本类型都算失败）。 */
function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 取正文里第一个花括号配平的对象，兼容模型在 JSON 前后加解释文字的情况。
 * 逐个字符扫描并跟踪字符串状态，所以 `"}"` 这种出现在字符串里的花括号不会被误判成结尾。
 */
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

/**
 * 拆掉模型的「多包一层」写法：整个入参只包在一个 `arguments` / `args` / `parameters` 键下时，
 * 取出里层的对象（里层还是字符串就继续递归解析）。
 * 只有单键对象才拆：多键对象里出现同名字段时按普通参数处理。
 */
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

/** 非 `null` 且非数组的对象；`null` 与数组都不算记录（后续要按键取值）。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * SDK 的 finishReason 归一成内部枚举。
 *
 * 有工具调用时一律记 `tool_call`，不看 SDK 给的值：主循环靠这个字段决定是否继续下一轮，
 * 所以是否继续以「模型确实调了工具」为准，而不是 provider 报的结束原因。
 */
export function normalizeFinishReason(reason: string | undefined, toolCallCount = 0) {
  if (toolCallCount > 0 || reason === "tool-calls") return "tool_call" as const;
  if (reason === "stop") return "stop" as const;
  if (reason === "length") return "length" as const;
  if (reason === "content-filter") return "content_filter" as const;
  if (reason === "error") return "error" as const;
  return "unknown" as const;
}

/**
 * 流式结束后在「增量拼接文本」与「SDK 结果文本」之间选一个用。
 *
 * 两路来源不同：增量是流里逐段攒的，SDK 结果文本来自最终响应，二者在过滤时机不同时长度会不同。
 * 任一路为空就用另一路，否则取更长的：无论哪一路更完整，都不会让已经流给用户的内容变少。
 * 返回的文本不保证干净：调用方还要过一遍 `stripInlineReasoningBlocks`。
 */
export function selectCompleteStreamText(streamedText: string, finalText: string): string {
  if (!finalText) return streamedText;
  if (!streamedText) return finalText;
  return finalText.length >= streamedText.length ? finalText : streamedText;
}

/**
 * 流里报「没有这个工具」时可恢复：模型调了当前（被策略过滤后的）工具集里没有的工具。
 * 返回该工具名，调用方把它当成一次工具调用回放（工具层回 `unknown_tool` 结果），
 * 让模型下一轮自己改；其余错误一律致命，返回 null。
 */
export function recoverableToolNameFromError(error: unknown): string | null {
  if (NoSuchToolError.isInstance(error)) return error.toolName ?? "unknown";
  return null;
}

/** 只接受 `number` 类型；字符串形式的数字不当数字用。 */
function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

/**
 * 取一次调用的缓存用量。
 *
 * 优先用 SDK 的 `usage.inputTokenDetails.cacheReadTokens`（v7 的一等字段），
 * 再退到旧字段 `cachedInputTokens`，最后到 provider metadata——一批 OpenAI 兼容 provider
 * 只在原始 wire 字段里报缓存命中。缓存写入量只有 metadata 里有。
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

/**
 * 从 provider metadata 里按字段名清单找缓存用量。
 *
 * 清单覆盖各家命名（`cache_read_input_tokens`、`cached_tokens`、`promptCacheHitTokens` 等），
 * 命中第一个有效数字即返回，所以同一对象里出现多个别名时以清单顺序为准。
 */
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

/** 把 metadata 展平成对象列表（含嵌套对象与数组元素），供字段名清单按顺序查找。 */
function flattenMetadataObjects(value: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  collectMetadataObjects(value, out, seen);
  return out;
}

/** 递归收集；`seen` 防环——自引用的 metadata 会让递归停不下来。 */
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

/** 按对象顺序、键顺序找第一个数字值；`0` 也算有效值。 */
function firstNumber(objects: Record<string, unknown>[], keys: string[]): number | undefined {
  for (const object of objects) {
    for (const key of keys) {
      const value = numberOrUndefined(object[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

/** Anthropic 的显式缓存断点选项；只有打了 `cacheMarker` 的消息会带上它。 */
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

/**
 * 把技能配置的 `effort` 变成 SDK 的推理强度选项。
 *
 * 开放式取值：既接受 SDK 的档位名（`low`/`medium`/`high`…），也接受直接给 Anthropic 的
 * 思考预算 token 数（≥1024 的整数）。给不出有效值时对应的 provider 选项就不带，
 * 不会发一个 provider 不认识的字段。`effort` 为空时返回空对象，调用方原样展开。
 */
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

/** 档位名必须在 SDK 的枚举里，否则返回 null 让调用方不发 `reasoning` 字段。 */
function sdkReasoningEffort(effort: string): SdkReasoningEffort | null {
  return SDK_REASONING_EFFORTS.has(effort) ? (effort as SdkReasoningEffort) : null;
}

/**
 * 档位名 → Anthropic 思考预算（token 数）：低 1024、中 4096、高 8192；
 * 直接给数字时要求是 ≥1024 的整数，更小或非整数返回 null。
 */
function anthropicThinkingBudget(effort: string): number | null {
  if (effort === "low") return 1024;
  if (effort === "medium") return 4096;
  if (effort === "high") return 8192;
  const parsed = Number(effort);
  return Number.isInteger(parsed) && parsed >= 1024 ? parsed : null;
}

// ── 消息映射与结果归一化 ─────────────────────────────────────────────────────────────

/** 把内部消息映射成 AI SDK 的 ModelMessage，同时剥掉内部标记。 */
export function toModelMessages(messages: AgentMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const [index, m] of messages.entries()) {
    if (m.role === "system") continue; // system 单独走 instructions 传
    // 思考内容带签名与加密数据原样回放，供 provider 校验历史一致性。
    const reasoningPart = reasoningPartsForMessage(m);
    const providerOptions = providerOptionsForMessage(m, reasoningPart);
    const contentParts = modelContentParts(m.content);
    const fileParts = filePartsForMessage(m.files);

    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      // 兼容旧暂停快照：只有随后已落结果的调用进入 SDK；缺结果的余项保持未执行。
      const resultIds = new Set<string>();
      for (
        let next = index + 1;
        next < messages.length && messages[next]?.role === "tool";
        next++
      ) {
        const id = messages[next]?.toolCallId;
        if (id) resultIds.add(id);
      }
      const pairedCalls =
        resultIds.size > 0 ? m.toolCalls.filter((call) => resultIds.has(call.id)) : m.toolCalls;
      out.push({
        role: "assistant",
        content: [
          ...reasoningPart,
          ...contentParts,
          ...pairedCalls.map((c) => ({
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

/** 内容块 → SDK 的 text/image part；字符串内容是纯文本时返回单个 text part，空串返回空数组。 */
function modelContentParts(content: AgentMessage["content"]): Array<TextPart | ImagePart> {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return content.map((part) => {
    if (part.type === "text") return part;
    return { type: "image" as const, image: new URL(part.image_url.url) };
  });
}

/**
 * 单条消息的 provider 选项：缓存断点，以及把思考文本以 `reasoning_content` 回放给
 * OpenAI 兼容端点。都没有时返回 undefined，让调用方省掉这个字段。
 */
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

/** 多段思考拼成一段 `reasoning_content`；没有内容返回 null（调用方据此不发该字段）。 */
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
 * v5 消息形状下的思考回放：签名与加密负载挂在 reasoning part 的
 * `providerOptions.anthropic` 上，而不是单独的 part 类型。
 */
interface ReasoningReplayPart {
  type: "reasoning";
  text: string;
  providerOptions?: { anthropic: Record<string, string> };
}

/**
 * 构造一条消息的思考 part：有 `reasoningDetails` 时逐条还原（加密条目只带 `redactedData`，
 * 文本条目带上签名），否则退回单段 `reasoning` 文本。没有思考时返回空数组。
 */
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
 * 把 v5 结果的思考 part（`{ type: "reasoning", text, providerOptions.anthropic.{signature,redactedData} }`）
 * 归一成内部用于回放历史的 `AgentReasoningDetail` 契约。
 * 没有可用内容时返回 undefined（表示这条消息没有思考要回放）。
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

/** 消息上的文件附件 → SDK 的 file part；缺 mediaType 或取不到数据的条目直接跳过。 */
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

/** SDK file part 的形状；`data` 允许是字节、base64 串、URL 或 provider 引用对象。 */
type ModelMessageFilePart = {
  type: "file";
  mediaType: string;
  data: Uint8Array | string | URL | Record<string, string>;
  filename?: string;
};

/**
 * 取文件数据，优先级：provider 引用（不重传字节）→ 内联字节/字符串 → URL。
 * 三者都没有、或 URL 非法时返回 null，调用方丢弃这个附件而不是让整次调用失败。
 */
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

/** provider 引用必须是非空、且每个值都是字符串的对象（SDK 要求这种形状才认）。 */
function isProviderReference(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length > 0 && entries.every(([key, ref]) => key.length > 0 && typeof ref === "string")
  );
}

/**
 * v5 的工具结果带类型：能解析成 JSON 的按 `json` 发出（兼容传输层会把它再序列化成
 * v4 代码发出的同一个 JSON 字符串），其余按纯文本发出。错误标记决定 `error-` 前缀。
 */
export function toToolResultOutput(text: string, isError = false) {
  try {
    // JSON.parse 返回 any，正好满足 SDK 的 JSONValue 契约。
    return {
      type: isError ? ("error-json" as const) : ("json" as const),
      value: JSON.parse(text),
    };
  } catch {
    return { type: isError ? ("error-text" as const) : ("text" as const), value: text };
  }
}

/**
 * 判断一条 tool 结果消息是不是错误结果，决定回给 provider 的 output 类型是 `error-*` 还是普通类型。
 * 优先用消息上的 `toolError`；旧转录没有这个字段时，退回按内容里有没有顶层 `error` 键推断
 * （旧运行时用的就是这个判别字段），并且只在这条兼容路径上做推断。
 */
function toolMessageIsError(message: AgentMessage): boolean {
  if (message.toolError !== undefined) return message.toolError;
  // 旧转录没有这个显式标记。它们运行时用的是同一个顶层 `error` 判别字段，
  // 所以只在这条兼容路径上做推断，新消息一律以 `toolError` 为准。
  try {
    const parsed = JSON.parse(agentMessageText(message.content));
    return isPlainRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, "error");
  } catch {
    return false;
  }
}
