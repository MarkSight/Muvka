/**
 * 技能隔离子会话的工具循环：反复让模型调用工具，直到它给出最终文本或触发退出条件。
 *
 * 与主会话循环的差别：这里不处理用户交互、历史压缩和流式增量。每次 LLM 调用都通过
 * `call` 回调交给宿主执行——purpose 固定为 `isolated_skill`，超时、调用次数与输出
 * token 预算、`AbortSignal` 全在回调里施加（见 `session.ts` 的 `runSkillSubagent`），
 * 本模块只管轮次上限和「必需工具」完成条件。
 *
 * 退出路径：
 *   1. 模型不再调工具：返回它的文本；缺必需工具时有界提醒，耗尽仍未提交则 incomplete。
 *   2. `completion === "tool_commit"` 且必需工具全部成功：直接返回固定完成语，不再问模型。
 *   3. 本轮工具调用与上一轮「名字 + 参数 + 结果」完全一致：还缺必需工具则注入催促、
 *      暂停后继续（停滞轮不消耗轮次上限，2026-10-10 用户裁决）；否则跳出循环，走第 4 条收尾。
 *   4. 轮次用尽：缺必需工具抛 `incomplete`；否则去掉工具再问一次，逼模型用已有信息收尾。
 *
 * 整体重跑：第 1、4 条的 `incomplete` 出口若发生在「本遍没有任何必需工具成功写入」时，
 * 清空本遍对话从初始消息重跑一次（每次调用最多一次）；仍失败则抛第二遍的错误。
 * 已有写入时不重跑，否则会重复写库。`stalled` 已不再由本循环抛出。
 */
import { stableStringify } from "@markartland/shared";
import { REQUIRED_TOOL_NUDGE, STALL_NUDGE } from "./continuation.js";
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

/**
 * 必需工具提醒的注入上限（每个子循环）。
 *
 * 提醒用满后仍缺提交则失败，避免无限续轮，也不能把未保存结果报为成功。
 */
const MAX_REQUIRED_TOOL_NUDGES = 2;

/** 停滞催促后的默认暂停时长：给弱模型/远端模型一个换思路的呼吸窗口。 */
const DEFAULT_STALL_PAUSE_MS = 5_000;

/** 可中断的暂停；停滞重试期间用户取消要能及时退出。 */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal?.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", finish);
  });
}

/** `runToolLoop` 的输入。除轮次上限外，LLM 调用的预算与超时都由 `call` 的提供方负责。 */
export interface ToolLoopOptions {
  /** 隔离子会话的 system prompt，整轮不变（技能包渲染结果，不是主会话 prompt）。 */
  system: string;
  /** 初始消息：调用方的 turn 上下文 + 任务文本；函数内部复制一份再追加，不改调用方数组。 */
  messages: AgentMessage[];
  registry: ToolRegistry;
  context: ToolContext;
  /** 技能声明的工具可见性策略；为空时全部核心工具可见。 */
  policy?: ToolVisibilityPolicy;
  /** 技能激活选项指定的模型；实际 provider/model 由 `call` 的提供方解析（技能模型 → 子 agent 模型 → 会话模型）。 */
  model?: string;
  /** 技能激活选项指定的推理档位，未指定时由宿主的默认档位决定。 */
  effort?: string;
  /** `tool_commit` 时技能一提交必需工具就结束，不再等模型自己收尾。 */
  completion?: SkillActivationOptions["completion"];
  /** 必须成功执行过才算完成的工具名；去重后逐一比对。 */
  requiredTools?: string[];
  /** 轮次上限，会话传 `maxToolRounds`；超限的收尾行为见 `runToolLoop`。 */
  maxRounds: number;
  /** 错误信息里的定位串，例如 `isolated-skill`。 */
  scope: string;
  /** 停滞催促后的暂停时长（ms）；测试传 0 跳过等待，未传用默认 5s。 */
  stallPauseMs?: number;
  /** 停滞重试期间响应取消的信号；来自宿主的任务 AbortSignal。 */
  signal?: AbortSignal;
  /** 发起一次 LLM 调用：提供方负责 purpose、超时、预算检查与 `AbortSignal`。 */
  call: (input: LlmCallInput) => Promise<LlmResponse>;
}

/**
 * 跑一遍隔离子会话的工具循环，返回最终文本和追加后的完整消息历史。
 *
 * 契约：`call` 每次返回一次 LLM 响应；本函数把助手消息与工具结果依次追加进内部消息数组，
 * 最后返回它（调用方据此落库/统计）。`purpose` 由调用方在 `call` 里设成 `isolated_skill`，
 * 每次调用的输出上限、超时与总预算也由调用方的执行策略决定，本模块不设这些值。
 *
 * 失败语义：`incomplete`（轮次用尽仍缺必需工具）以抛错结束，不返回半成品；
 * 轮次用尽但必需工具齐全时会额外做一次无工具调用，取出最终文本。停滞（重复同样调用）
 * 不再是失败出口：催促、暂停后继续，直到提交成功或预算/取消终止。
 */
export async function runToolLoop(
  options: ToolLoopOptions,
): Promise<{ text: string; messages: AgentMessage[] }> {
  try {
    return await runToolLoopPass(options);
  } catch (error) {
    if (!(error instanceof NoWriteIncompleteError)) throw error;
    // 模型两次提醒后仍没调用任何写入工具：本遍没有产生副作用，从头再来一遍比直接失败划算。
    try {
      return await runToolLoopPass(options);
    } catch (retryError) {
      if (retryError instanceof NoWriteIncompleteError) throw retryError.toExecutionError();
      throw retryError;
    }
  }
}

/** 「缺必需工具且本遍没有任何必需工具成功」的内部标记，只在 `runToolLoop` 内部流转。 */
class NoWriteIncompleteError extends Error {
  constructor(private readonly detail: string) {
    super(detail);
  }
  toExecutionError(): LlmExecutionError {
    return new LlmExecutionError("incomplete", this.detail);
  }
}

/** 抛出 `incomplete`；本遍没有任何必需工具成功时换成可重跑的内部标记。 */
function incompleteError(
  scope: string,
  missingRequiredTools: string[],
  requiredTools: string[],
  successfulTools: Set<string>,
): Error {
  const detail = `required_tools_incomplete:${scope}:${missingRequiredTools.join(",")}`;
  const wroteRequired = requiredTools.some((toolName) => successfulTools.has(toolName));
  return wroteRequired
    ? new LlmExecutionError("incomplete", detail)
    : new NoWriteIncompleteError(detail);
}

async function runToolLoopPass(
  options: ToolLoopOptions,
): Promise<{ text: string; messages: AgentMessage[] }> {
  const messages = [...options.messages];
  const successfulTools = new Set<string>();
  const requiredTools = [...new Set(options.requiredTools ?? [])];
  let lastToolRoundFingerprint = "";
  let requiredToolNudgeCount = 0;
  const stallPauseMs = options.stallPauseMs ?? DEFAULT_STALL_PAUSE_MS;

  for (let round = 0; round < options.maxRounds; round++) {
    const offeredTools = options.registry.serialize(options.policy);
    const response = await options.call({
      system: options.system,
      messages,
      tools: offeredTools,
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
        throw incompleteError(options.scope, missingRequiredTools, requiredTools, successfulTools);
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
          policy: options.policy,
          toolNames: offeredTools.map((tool) => tool.name),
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
    // 停滞检测：比对「工具名 + 参数 + 结果」的稳定序列化。指纹相同说明这一轮什么也没推进
    // （模型在原地重试同样的调用）；缺必需工具时催促后原轮重试，不再报 stalled。
    // 注意这段判断排在下面的 tool_commit 捷径之前：重复轮次不会走 tool_commit 返回。
    if (toolRoundFingerprint === lastToolRoundFingerprint) {
      const missingRequiredTools = requiredTools.filter(
        (toolName) => !successfulTools.has(toolName),
      );
      if (missingRequiredTools.length > 0) {
        // 停滞不再终止子循环（2026-10-10 用户裁决）：注入催促、暂停后原轮重试。
        // continue 会执行 round++，先回退让停滞轮不消耗轮次上限；真正的停止护栏
        // 是调用/输出预算（budget_exhausted，允许停止）与 AbortSignal（取消）。
        messages.push({ role: "user", content: STALL_NUDGE, systemInjected: true });
        await delay(stallPauseMs, options.signal);
        round--;
        continue;
      }
      break;
    }
    lastToolRoundFingerprint = toolRoundFingerprint;
    if (
      options.completion === "tool_commit" &&
      requiredTools.length > 0 &&
      requiredTools.every((toolName) => successfulTools.has(toolName))
    ) {
      // tool_commit 的语义：必需工具都成功 = 交付完成，收尾文本不依赖模型再输出什么。
      const confirmation = "已完成并保存。";
      messages.push({ role: "assistant", content: confirmation });
      return { text: confirmation, messages };
    }
  }

  const missingRequiredTools = requiredTools.filter((toolName) => !successfulTools.has(toolName));
  if (missingRequiredTools.length > 0) {
    throw incompleteError(options.scope, missingRequiredTools, requiredTools, successfulTools);
  }

  // 轮次预算用尽。轮次上限是防跑飞的护栏，不该变成硬失败把子 agent 已经做出来的东西全丢掉。
  // 这里去掉工具再问一次，逼模型用已收集到的信息给出最终文本；这次调用也让调用方计费，
  // 所以宿主的调用次数预算要为收尾留头寸（`session.ts` 把 `maxCalls` 抬到 `maxToolRounds + 2`）。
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

/** 把 `undefined` 结果归一成 `null`，让落进消息和指纹的内容可稳定序列化。 */
function normalizeToolResult(result: unknown): unknown {
  return result === undefined ? null : result;
}
