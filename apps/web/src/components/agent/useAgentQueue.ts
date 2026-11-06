/**
 * Agent 排队输入的客户端数据通道：唯一定义查询键 `["agent-queue", projectId, sessionId]`，并封装入队、
 * 标记引导、取回编辑、立即发送四个命令（设计 D-1006）。
 *
 * 数据通道：对话面板 → 本 hook → `/api/projects/<id>/agent/queue`（服务端持久化队列，唯一事实来源）。
 * 边界：只做请求与投影，不持有队列副本；`data-agent_queue` / `data-agent_steer` 数据块到达时由调用方
 * 调用 `invalidate`。远端轮次进行中且本地没有流时每 5 秒轮询，与历史查询同口径。
 */
"use client";

import { containsAgentMention } from "@/lib/agentMentionSyntax";
import { api } from "@/lib/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

/** 排队条目的界面视图（与服务端 `QueuedInputView` 同形）。 */
export interface QueuedInputView {
  id: string;
  text: string;
  steer: boolean;
  createdAt: number;
}

/** 回合阶段：压缩期间不允许新增排队。 */
export type AgentTurnPhase = "running" | "compressing";

/** 排队接口随队列返回的轮次状态。 */
interface QueueResponse {
  items: QueuedInputView[];
  turn: { active: boolean; phase: AgentTurnPhase | null };
}

/** 提交按钮在当前输入下的形态。 */
export type AgentQueueSubmitMode = "send" | "queue" | "text_only" | "compacting" | "empty";

/**
 * 判定提交按钮的形态：非流式直接发送；流式时纯文字入队，带附件或 @ 提及只提示、压缩阶段禁用。
 * 空文本在流式时也不可入队（`empty`），非流式的空判定仍归提交函数自己。
 */
export function agentQueueSubmitMode(input: {
  streaming: boolean;
  phase: AgentTurnPhase | null;
  hasFiles: boolean;
  text: string;
}): AgentQueueSubmitMode {
  if (!input.streaming) return "send";
  if (input.phase === "compressing") return "compacting";
  if (input.hasFiles || containsAgentMention(input.text)) return "text_only";
  if (!input.text.trim()) return "empty";
  return "queue";
}

/** 取回编辑的原文放回输入框：输入框为空直接填，否则以空行追加。 */
export function mergeRetrievedText(current: string, retrieved: string): string {
  return current.trim() ? `${current}\n\n${retrieved}` : retrieved;
}

/** 排队查询键；全仓库只在这里拼。 */
export function agentQueueKey(projectId: string, sessionId: string | null) {
  return ["agent-queue", projectId, sessionId] as const;
}

/** 入队时随请求带上的对话框设置，续跑回合沿用。 */
export interface EnqueueOptions {
  model?: string | null;
  effort?: string;
  context?: unknown;
}

/**
 * 某会话的排队读写。`sessionId` 为 null（项目还没有会话）时不请求。
 * `enqueue` 在服务端说「没有活动轮次」（`agent_turn_idle`）时返回 `"idle"`，由调用方改走直接发送；
 * 其余失败抛出带稳定码的 Error。
 */
export function useAgentQueue(
  projectId: string,
  sessionId: string | null,
  options: { remoteActive: boolean; localStreaming: boolean },
) {
  const queryClient = useQueryClient();
  const key = agentQueueKey(projectId, sessionId);
  const query = useQuery({
    queryKey: key,
    enabled: sessionId !== null,
    queryFn: () =>
      api<QueueResponse>(
        `/api/projects/${projectId}/agent/queue?sessionId=${encodeURIComponent(sessionId ?? "")}`,
      ),
    refetchInterval: options.remoteActive && !options.localStreaming ? 5000 : false,
  });
  const base = `/api/projects/${projectId}/agent/queue`;

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: agentQueueKey(projectId, sessionId) });
  }, [queryClient, projectId, sessionId]);

  const enqueue = useCallback(
    async (text: string, extra: EnqueueOptions): Promise<"queued" | "idle"> => {
      try {
        await api(base, {
          method: "POST",
          json: {
            sessionId,
            text,
            ...(extra.model !== undefined ? { model: extra.model } : {}),
            ...(extra.effort ? { effort: extra.effort } : {}),
            ...(extra.context ? { context: extra.context } : {}),
          },
        });
      } catch (error) {
        if (error instanceof Error && error.message === "agent_turn_idle") return "idle";
        throw error;
      } finally {
        invalidate();
      }
      return "queued";
    },
    [base, sessionId, invalidate],
  );

  const steer = useCallback(
    async (itemId: string) => {
      try {
        await api(`${base}/${encodeURIComponent(itemId)}`, {
          method: "PATCH",
          json: { sessionId, steer: true },
        });
      } finally {
        invalidate();
      }
    },
    [base, sessionId, invalidate],
  );

  /** 删除并返回原文：「取回编辑」与「移出排队」共用同一个服务端命令。 */
  const retrieve = useCallback(
    async (itemId: string): Promise<string> => {
      try {
        const { item } = await api<{ item: { text: string } }>(
          `${base}/${encodeURIComponent(itemId)}?sessionId=${encodeURIComponent(sessionId ?? "")}`,
          { method: "DELETE" },
        );
        return item.text;
      } finally {
        invalidate();
      }
    },
    [base, sessionId, invalidate],
  );

  const dispatch = useCallback(async () => {
    try {
      await api(`${base}/dispatch`, { method: "POST", json: { sessionId } });
    } finally {
      invalidate();
    }
  }, [base, sessionId, invalidate]);

  return {
    items: query.data?.items ?? [],
    turnActive: query.data?.turn.active ?? false,
    phase: query.data?.turn.phase ?? null,
    invalidate,
    enqueue,
    steer,
    retrieve,
    dispatch,
  };
}

/** 流式 POST 的 409 等失败经传输层抛出时，`message` 是响应体原文；这里取出其中的稳定码。 */
function transportErrorCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  try {
    const body = JSON.parse(error.message) as { error?: unknown };
    return typeof body.error === "string" && /^[a-z][a-z0-9_]*$/.test(body.error)
      ? body.error
      : null;
  } catch {
    return /^[a-z][a-z0-9_]*$/.test(error.message) ? error.message : null;
  }
}

/** 直接发送撞上别处刚开的轮次（409 `agent_turn_busy`）。 */
export function isTurnBusyError(error: unknown): boolean {
  return transportErrorCode(error) === "agent_turn_busy";
}

/** 把「响应体 JSON 当 message」的传输错误归一成 `new Error(稳定码)`，其余原样返回。 */
export function normalizeTransportError(error: unknown): unknown {
  const code = transportErrorCode(error);
  return code && error instanceof Error && error.message !== code ? new Error(code) : error;
}
