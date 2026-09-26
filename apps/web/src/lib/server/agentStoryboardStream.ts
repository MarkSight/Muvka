/**
 * 把 agent 的 `write_storyboard_rows` 调用实时镜像进生成流：分镜表格在整轮结束前就能逐行显示。
 *
 * 数据通道：session 的 tool_call / tool_result 事件 → 本桥 → 生成流注册表（key 为 `storyboard:<scriptEpisodeId>`）
 * → 项目 SSE → 分镜面板。与 {@link createAgentDocStreamBridge} 的区别：这里推的是结构化行（`item`），
 * 不是文档文本。
 * 时序：tool_call 一到就先 `begin` 再逐行推 `item`（started → item…），tool_result 回来才 `done` 或 `error`。
 * 边界：尽力而为的实时反馈，行落库仍由工具本身完成；桥自身异常只记日志，不影响轮次。
 */

import type { ToolCall } from "@markartland/agent";
import {
  type GenerationStreamRegistry,
  generationStream,
  generationStreamKey,
} from "./generationStream";

/** `write_storyboard_rows` 工具名；只有它会被镜像。 */
const STORYBOARD_TOOL = "write_storyboard_rows";

/** 桥只需要项目维度；剧集 id 直接作为流 key 的一部分。 */
interface StoryboardStreamContext {
  projectId: string;
}

/** 一次调用打开的流：key 与推入的行数（行数只用于记录，不做校验）。 */
interface StoryboardCall {
  key: string;
  rowCount: number;
}

/**
 * 创建一轮的桥。`registry` 只为测试注入。
 *
 * 每次 `feedToolCall` 都会重新 `begin`（丢弃同名流的旧缓冲），因为一次工具调用代表一次完整重建；
 * 同一剧集连续两次写入以最后一次为准。
 */
export function createAgentStoryboardStreamBridge(
  ctx: StoryboardStreamContext,
  registry: GenerationStreamRegistry = generationStream,
) {
  const calls = new Map<string, StoryboardCall>();

  return {
    /** 工具调用：参数不合法（缺剧集 id 或空行数组）就不开流，留给轮末的权威写入处理。 */
    feedToolCall(call: ToolCall): void {
      if (call.name !== STORYBOARD_TOOL) return;
      try {
        const scriptEpisodeId = call.arguments.scriptEpisodeId;
        const rows = call.arguments.rows;
        if (typeof scriptEpisodeId !== "string" || !Array.isArray(rows) || rows.length === 0) {
          return;
        }
        const key = generationStreamKey.storyboard(scriptEpisodeId);
        registry.begin(ctx.projectId, key);
        for (const row of rows) registry.pushItem(ctx.projectId, key, row);
        calls.set(call.id, { key, rowCount: rows.length });
      } catch (error) {
        console.error(
          "[agent-storyboard-stream] agent storyboard stream bridge tool_call failed:",
          error,
        );
      }
    },

    /** 工具结果：带错误就 `fail`，否则 `finish`；没登记过的 callId 直接忽略（例如参数不合法时没开流）。 */
    settleToolResult(callId: string, result: unknown): void {
      const call = calls.get(callId);
      if (!call) return;
      calls.delete(callId);
      try {
        const error = storyboardToolError(result);
        if (error) registry.fail(ctx.projectId, call.key, error);
        else registry.finish(ctx.projectId, call.key);
      } catch (err) {
        console.error(
          "[agent-storyboard-stream] agent storyboard stream bridge tool_result failed:",
          err,
        );
      }
    },

    /** 轮次中止/报错时把所有已开的流标为失败，并清空登记（此时不会再有对应的 tool_result）。 */
    failAll(reason: string): void {
      for (const call of calls.values()) {
        try {
          registry.fail(ctx.projectId, call.key, reason);
        } catch {
          /* best-effort */
        }
      }
      calls.clear();
    },
  };
}

/** 从工具结果取失败原因：优先显式 `error` 文本，其次 `ok === false`（用固定码 `storyboard_write_failed`）。 */
function storyboardToolError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const maybe = result as { error?: unknown; ok?: unknown };
  if (typeof maybe.error === "string" && maybe.error.trim()) return maybe.error;
  if (maybe.ok === false) return "storyboard_write_failed";
  return null;
}
