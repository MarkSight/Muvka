/**
 * 把 agent 会话事件流翻译成 AI-SDK UI message stream 的 chunk。
 *
 * 同一套事件族在两条流上都由本模块渲染：POST 的实时轮次与 GET 的断线重连（resume）。抽出来共用是为了让
 * 两个流面逐字节一致——中途重连的客户端看到的，和它从未断线时看到的完全相同。
 *
 * 数据通道：session 事件 → 本模块 → UI message stream → 浏览器。
 * 时序：`turn_started` 一到就发 `data-sync` 通知面板刷新，不等首个 token；
 * `assistant_delta` 是流式形态、`assistant_text` 是非流式兜底，两者互斥——已经流过增量就不再补发最终文本，
 * 否则同一段内容会出现两遍。
 * 边界：这里只做 wire 协议与显示裁剪，历史落库归 transcript owner；数据库才是事实来源，流只是实时反馈。
 * writer 可能已被关闭（用户停止或断线）而 agent 循环还在发事件，所有写入都吞异常：死流不得带坏轮次与回放。
 */

import { AGENT_STEER_DATA_PART_TYPE, toAgentApprovalDataPart } from "@/lib/agentUiMessage";
import { defaultTextModelName } from "@/lib/server/llm";
import type { SessionEvent } from "@muvka/agent";
import type { MuvkaDb } from "@muvka/db";
import { estimateTextCost } from "@muvka/providers";
import { collectProjectChanges } from "@muvka/shared";
import type { UIMessageStreamWriter } from "ai";
import type { AgentTranscriptUsage } from "./agentTranscript";

/** 写入端只需要 `write`：POST 的流写入器满足它，无客户端的续跑回合用空实现。 */
export type AgentStreamSink = Pick<UIMessageStreamWriter, "write">;

/** 结果会改变页面结构化状态、需要面板重新拉取内容的工具。 */
export const SYNC_TOOLS = new Set([
  "write_project_state",
  "write_storyboard_rows",
  "create_generation_task",
  "invoke_skill",
]);

/** 一次轮次的累计流状态；每条事件都按它增量更新，轮末汇总成 usage 注解。 */
export interface AgentStreamWriterState {
  /** toolCallId → toolName；`tool_result` 靠它判断要不要发同步通知。 */
  callNames: Map<string, string>;
  /**
   * `assistant_delta` 与 `assistant_text` 互斥：前者是流式形态，后者是非流式兜底。
   * 已经见过增量后，最终文本事件被抑制，避免输出显示两遍。
   */
  sawAssistantDelta: boolean;
  /**
   * 打开中的流式块 id。UI message stream 按 block id 合并 chunk，因此每段连续的文本（或推理）
   * 恰好合成一个 UI part；一次工具调用或文本/推理切换都会结束当前段，下一个增量开新 part，
   * 从而在 transcript 里保持 v4 的 part 分组顺序。
   */
  openTextId: string | null;
  openReasoningId: string | null;
  /** 自增的块序号，用来生成 `txt-N` / `rsn-N` id，保证同一轮内不重名。 */
  blockSeq: number;
  /** 本轮所有模型调用的 token 累计值，未上报的字段按 0 计。 */
  totals: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  /** A1：跨本轮所有模型调用累计的生命周期耗时，单位毫秒。 */
  performance: {
    stepDurationMs: number;
    toolDurationMs: number;
    /** 首个输出耗时，单位毫秒；null = 本轮还没观测到。 */
    timeToFirstOutputMs: number | null;
  };
}

/** 新建一份空状态；每个轮次（POST 与 GET 回放各自）一份。 */
export function createAgentStreamWriterState(): AgentStreamWriterState {
  return {
    callNames: new Map(),
    sawAssistantDelta: false,
    openTextId: null,
    openReasoningId: null,
    blockSeq: 0,
    totals: { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    performance: { stepDurationMs: 0, toolDurationMs: 0, timeToFirstOutputMs: null },
  };
}

/**
 * 把一条 session 事件写进 UI message stream。writer 可能已经关闭（停止或断线）而 agent 循环还在继续，
 * 因此每次写入都包在 try 里：死流不能中断轮次，也不能中断回放。
 *
 * 事件族映射（POST 实时与 GET 重连走同一份）：
 * `turn_started` → 历史刷新 `data-sync`；`assistant_delta` / `assistant_text` → 文本 part；
 * `reasoning_delta` → 推理 part；`tool_call` / `tool_result` → 动态工具 part，并按需补发
 * `data-tool_error`（稳定错误码）与 `data-tool_timing`（耗时）；`approval`、`user_question`、
 * `state_changed`、`usage` 各有对应 data part 或内部累计；`steer_injected` → `data-agent_steer`；
 * `skill_started`、`compression_started` 与未知事件不写流。
 */
export function writeAgentStreamEvent(
  writer: AgentStreamSink,
  event: SessionEvent,
  state: AgentStreamWriterState,
  meta: { projectId: string; sessionId: string },
): void {
  const safeWrite = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* 流已关闭，忽略 */
    }
  };

  switch (event.type) {
    case "skill_started":
      break;
    case "turn_started":
      safeWrite(() =>
        writer.write({
          type: "data-sync",
          transient: true,
          data: {
            changes: [
              { domain: "agent_history", projectId: meta.projectId, objectId: meta.sessionId },
            ],
          },
        }),
      );
      break;
    case "assistant_delta":
      state.sawAssistantDelta = true;
      safeWrite(() => writeTextDelta(writer, state, event.text));
      break;
    case "assistant_text":
      if (!state.sawAssistantDelta) {
        safeWrite(() => writeTextDelta(writer, state, event.text));
      }
      break;
    case "reasoning_delta":
      safeWrite(() => writeReasoningDelta(writer, state, event.text));
      break;
    case "tool_call":
      state.callNames.set(event.call.id, event.call.name);
      safeWrite(() => {
        closeOpenStreamBlocks(writer, state);
        writer.write({
          type: "tool-input-available",
          toolCallId: event.call.id,
          toolName: event.call.name,
          input: event.call.arguments,
          dynamic: true,
        });
      });
      break;
    case "tool_result": {
      const errorCode = extractToolErrorCode(event.result);
      const isError = isToolResultErrorValue(event.result);
      safeWrite(() =>
        writer.write(
          isError
            ? {
                type: "tool-output-error",
                toolCallId: event.callId,
                errorText: toolResultErrorText(event.result),
                dynamic: true,
              }
            : {
                type: "tool-output-available",
                toolCallId: event.callId,
                output: truncateAgentResult(event.result),
                dynamic: true,
              },
        ),
      );
      // B2：工具返回稳定错误码（invalid_tool_context、unknown_tool 等）时单独发一个 data part，
      // UI 不必解析（可能已被截断的）output 就能给失败着色。
      if (errorCode) {
        safeWrite(() =>
          writer.write({
            type: "data-tool_error",
            transient: true,
            data: { toolCallId: event.callId, code: errorCode },
          }),
        );
      }
      // A2：每件工具的耗时，让 StepsBlock 不必自己计时就能显示。
      if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
        safeWrite(() =>
          writer.write({
            type: "data-tool_timing",
            transient: true,
            data: { toolCallId: event.callId, durationMs: Math.max(0, event.durationMs as number) },
          }),
        );
      }
      // 任何写状态的工具结束 → 通知页面重新拉内容。
      const name = state.callNames.get(event.callId);
      if (name && SYNC_TOOLS.has(name)) {
        const changes = collectProjectChanges(event.result);
        safeWrite(() =>
          writer.write({ type: "data-sync", transient: true, data: { tool: name, changes } }),
        );
      }
      break;
    }
    case "approval":
      safeWrite(() =>
        writer.write({
          ...toAgentApprovalDataPart({ type: "approval", ...event.approval }),
          transient: false,
        }),
      );
      break;
    case "usage":
      state.totals.promptTokens += event.usage.promptTokens || 0;
      state.totals.completionTokens += event.usage.completionTokens || 0;
      state.totals.cacheReadTokens += event.usage.cacheReadTokens ?? 0;
      state.totals.cacheWriteTokens += event.usage.cacheWriteTokens ?? 0;
      if (event.performance) {
        const step = event.performance.stepDurationMs;
        const tool = event.performance.toolDurationMs;
        const ttfo = event.performance.timeToFirstOutputMs;
        if (typeof step === "number" && Number.isFinite(step)) {
          state.performance.stepDurationMs += Math.max(0, step);
        }
        if (typeof tool === "number" && Number.isFinite(tool)) {
          state.performance.toolDurationMs += Math.max(0, tool);
        }
        if (
          typeof ttfo === "number" &&
          Number.isFinite(ttfo) &&
          state.performance.timeToFirstOutputMs === null
        ) {
          state.performance.timeToFirstOutputMs = Math.max(0, ttfo);
        }
      }
      break;
    case "state_changed":
      safeWrite(() =>
        writer.write({ type: "data-sync", transient: true, data: { changes: event.changes } }),
      );
      break;
    case "user_question":
      safeWrite(() =>
        writer.write({
          type: "data-user_question",
          transient: true,
          data: { question: event.question },
        }),
      );
      break;
    case "steer_injected":
      // 非瞬态：引导是用户真实说出的话，历史回放与重连都要看到它出现在工具轮之间
      safeWrite(() =>
        writer.write({
          type: AGENT_STEER_DATA_PART_TYPE,
          data: { items: event.items.map((item) => ({ id: item.id, text: item.text })) },
        }),
      );
      break;
    default:
      break;
  }
}

/**
 * 写文本增量：有推理块开着就先结束它，没有文本块就新开一个（`txt-N`），然后写 delta。
 * 文本与推理的块切换逻辑必须成对，否则 UI 侧会收到没有 start 的 delta。
 */
function writeTextDelta(
  writer: AgentStreamSink,
  state: AgentStreamWriterState,
  text: string,
): void {
  if (state.openReasoningId) {
    writer.write({ type: "reasoning-end", id: state.openReasoningId });
    state.openReasoningId = null;
  }
  if (!state.openTextId) {
    state.openTextId = `txt-${state.blockSeq++}`;
    writer.write({ type: "text-start", id: state.openTextId });
  }
  writer.write({ type: "text-delta", id: state.openTextId, delta: text });
}

/** 写推理增量，与 {@link writeTextDelta} 对称：先关文本块，没有推理块就以 `rsn-N` 新开一个。 */
function writeReasoningDelta(
  writer: AgentStreamSink,
  state: AgentStreamWriterState,
  text: string,
): void {
  if (state.openTextId) {
    writer.write({ type: "text-end", id: state.openTextId });
    state.openTextId = null;
  }
  if (!state.openReasoningId) {
    state.openReasoningId = `rsn-${state.blockSeq++}`;
    writer.write({ type: "reasoning-start", id: state.openReasoningId });
  }
  writer.write({ type: "reasoning-delta", id: state.openReasoningId, delta: text });
}

/** 关掉打开中的文本/推理块，让下一次增量开新的 UI part。工具调用与轮次收尾前都要调。 */
export function closeOpenStreamBlocks(
  writer: AgentStreamSink,
  state: AgentStreamWriterState,
): void {
  if (state.openTextId) {
    writer.write({ type: "text-end", id: state.openTextId });
    state.openTextId = null;
  }
  if (state.openReasoningId) {
    writer.write({ type: "reasoning-end", id: state.openReasoningId });
    state.openReasoningId = null;
  }
}

/** 收尾一轮：关掉未闭合的块，写一条带 usage 的 `message-metadata`，最后发 `finish`。顺序不可调整。 */
export function writeAgentTurnFinish(
  writer: AgentStreamSink,
  state: AgentStreamWriterState,
  db: MuvkaDb,
  projectId: string,
  modelOverride?: string,
): void {
  const safeWrite = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* 流已关闭，忽略 */
    }
  };
  safeWrite(() => closeOpenStreamBlocks(writer, state));
  safeWrite(() =>
    writer.write({
      type: "message-metadata",
      messageMetadata: {
        usages: [agentUsageAnnotation(state, db, projectId, modelOverride)],
      },
    }),
  );
  safeWrite(() => writer.write({ type: "finish" }));
}

/**
 * 把累计 token 与耗时折算成 transcript 的 usage 注解。
 *
 * 模型名优先用调用方传入的覆盖值（本轮的对话级选择），否则取项目全局默认文本模型；
 * 两者都没有时按空模型名估算，成本算不出来就返回 null 而不是 0。
 * `totalTokens` 是 UI 显示口径：prompt + completion + cacheWrite，cacheRead 不计入。
 */
export function agentUsageAnnotation(
  state: AgentStreamWriterState,
  db: MuvkaDb,
  projectId: string,
  modelOverride?: string,
): AgentTranscriptUsage {
  const model = modelOverride || defaultTextModelName(db, projectId) || "";
  const { costUsd } = estimateTextCost(model, state.totals);
  return {
    type: "usage",
    ...state.totals,
    totalTokens:
      state.totals.promptTokens + state.totals.completionTokens + state.totals.cacheWriteTokens,
    cacheHit: state.totals.cacheReadTokens > 0,
    costUsd,
    performance: {
      stepDurationMs: state.performance.stepDurationMs,
      toolDurationMs: state.performance.toolDurationMs,
      timeToFirstOutputMs: state.performance.timeToFirstOutputMs,
    },
  };
}

/**
 * 裁剪工具结果供界面显示：JSON 化后超过 2000 个字符就截断并追加 `… (truncated)`。
 * 2000 是显示上限，不影响落库的完整结果；未超限时原样返回，不改变类型。
 * approvals 路由也用它，保证同一条结果在流与详情里长度一致。
 */
export function truncateAgentResult(result: unknown): unknown {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text && text.length > 2000) return `${text.slice(0, 2000)}… (truncated)`;
  return result;
}

/** 失败摘要沿用显示裁剪；完整结构化反馈仍由工具结果传给模型。 */
function toolResultErrorText(result: unknown): string {
  if (result && typeof result === "object") {
    const value = result as { message?: unknown; error?: unknown };
    if (typeof value.message === "string") return String(truncateAgentResult(value.message));
    if (
      value.error &&
      typeof value.error === "object" &&
      "message" in value.error &&
      typeof value.error.message === "string"
    )
      return String(truncateAgentResult(value.error.message));
    return String(truncateAgentResult(value.error) ?? "Tool failed");
  }
  return "Tool failed";
}

/** 工具结果带自身 error 属性时使用 SDK 的专用失败消息类型。 */
function isToolResultErrorValue(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.prototype.hasOwnProperty.call(result, "error");
}

/** 取 `result.error.code` 里的稳定错误码；没有该字段或不是字符串时返回 null。 */
function extractToolErrorCode(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const error = (result as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}
