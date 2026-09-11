import type { ToolCall } from "@markartland/agent";
import {
  type GenerationStreamRegistry,
  generationStream,
  generationStreamKey,
} from "./generationStream";

const STORYBOARD_TOOL = "write_storyboard_rows";

interface StoryboardStreamContext {
  projectId: string;
}

interface StoryboardCall {
  key: string;
  rowCount: number;
}

export function createAgentStoryboardStreamBridge(
  ctx: StoryboardStreamContext,
  registry: GenerationStreamRegistry = generationStream,
) {
  const calls = new Map<string, StoryboardCall>();

  return {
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

function storyboardToolError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const maybe = result as { error?: unknown; ok?: unknown };
  if (typeof maybe.error === "string" && maybe.error.trim()) return maybe.error;
  if (maybe.ok === false) return "storyboard_write_failed";
  return null;
}
