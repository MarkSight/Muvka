/**
 * 项目会话列表与「当前选中会话」的唯一 owner：列表查询、选中内容的持久化、新建/删除、翻页步长都在这里。
 *
 * 数据通道：`/api/projects/<项目 id>/agent/conversations`（查询键 `["agent-conversations", projectId]`）
 * → 本 hook → 全页 Agent 控制台与画布命令栏；`useAgentConversations.test.ts` 按源码文本断言这两个
 * 调用方不得自己拼持久化键或会话创建请求。
 * 缓存隔离：查询键里带 projectId，切项目即换缓存；选中项按项目存在 localStorage 的
 * `agentSelectedSession:<项目 id>` 里，那是唯一允许拼这个键的地方。
 * 清理：选中项刻意跨卸载保留（导航离开再回来要回到同一个会话）；删除会话时若删的是选中项，
 * 选中态回落为 null，由服务端的活跃会话指针接手。本 hook 不建长连接，没有需要关闭的订阅。
 */
"use client";

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

export interface AgentConversationListItem {
  id: string;
  title: string;
  /** 最后一条消息的时间，Unix 毫秒；空会话可能为 0，展示时回退到 `updatedAt`。 */
  lastMessageAt: number;
  /** 会话行更新时间，Unix 毫秒。 */
  updatedAt: number;
}

interface ConversationsResponse {
  /** 服务端认定的活跃会话；null 表示该项目还没有任何会话。 */
  activeSessionId: string | null;
  conversations: AgentConversationListItem[];
  /** 本页是否取满（不是精确总数）：取满就还能再翻一页。 */
  hasMore: boolean;
}

/**
 * 某项目「上次选中的会话」在 localStorage 里的键。
 *
 * 以项目为前缀，避免跨项目读到别人的会话 id。键的形状被 `useAgentConversations.test.ts` 锁定，
 * 改动会同时影响那个测试与页面参数同步逻辑。
 */
export function agentConversationSelectionKey(projectId: string): string {
  return `agentSelectedSession:${projectId}`;
}

/**
 * 会话侧栏的数据与操作入口。
 *
 * 选中会话的优先级：本地选过就用本地的，否则用服务端的 `activeSessionId`。列表按 `limit` 取，
 * `loadMore` 每次加一个初始步长（服务端把 limit 钳在 1～100）。
 * 副作用：新建会写一行会话并把项目活跃指针指向它；删除会同时失效被删会话的历史缓存。
 */
export function useAgentConversations(projectId: string, initialLimit = 5) {
  const queryClient = useQueryClient();
  const [limit, setLimit] = useState(initialLimit);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectionKey = agentConversationSelectionKey(projectId);

  useEffect(() => {
    const saved = localStorage.getItem(selectionKey);
    // 只在存过选择时覆盖；没有记录就保持当前选中态（首次挂载即 null，交给 activeSessionId）。
    if (saved) setSelectedSessionId(saved);
  }, [selectionKey]);

  const selectSession = useCallback(
    (id: string | null) => {
      setSelectedSessionId(id);
      // null 表示回到「跟随服务端活跃会话」，所以要把持久化记录删掉，否则下次挂载又选回旧会话。
      if (id) localStorage.setItem(selectionKey, id);
      else localStorage.removeItem(selectionKey);
    },
    [selectionKey],
  );

  const conversations = useQuery({
    queryKey: ["agent-conversations", projectId],
    queryFn: () =>
      api<ConversationsResponse>(`/api/projects/${projectId}/agent/conversations?limit=${limit}`),
  });

  const invalidateConversations = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
  }, [projectId, queryClient]);

  const createConversation = useMutation({
    mutationFn: () =>
      api<{ sessionId: string }>(`/api/projects/${projectId}/agent/conversations`, {
        method: "POST",
      }),
    onSuccess: (data) => {
      selectSession(data.sessionId);
      invalidateConversations();
    },
  });

  const deleteConversation = useMutation({
    mutationFn: (sessionId: string) =>
      api(`/api/projects/${projectId}/agent/conversations/${sessionId}`, { method: "DELETE" }),
    onSuccess: (_data, deletedSessionId) => {
      // 删的就是当前选中项时先清掉选中态（组件内状态不会自己知道这行没了）；随后失效列表，
      // 让服务端重新给出活跃会话。
      if (selectedSessionId === deletedSessionId) selectSession(null);
      invalidateConversations();
      // 已删会话与 "active" 两条历史缓存都要失效：前者避免进入幽灵会话，后者是因为服务端可能
      // 已把活跃会话切走，而历史查询的键里 active 表示「不带 sessionId」的那一份。
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, deletedSessionId] });
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, "active"] });
    },
  });

  const ensureActiveSession = useCallback(async () => {
    // 本地没选、服务端也没有活跃会话时才新建；调用方（如画布命令栏）要的是一个确定的会话 id，
    // 拿不到就必须先建，不能把空 id 发出去。创建失败会让这个 promise 抛出，由调用方处理。
    const sessionId = selectedSessionId ?? conversations.data?.activeSessionId;
    if (sessionId) return sessionId;
    const created = await createConversation.mutateAsync();
    return created.sessionId;
  }, [conversations.data?.activeSessionId, createConversation, selectedSessionId]);

  return useMemo(
    () => ({
      conversations,
      selectedSessionId,
      // 组件渲染与 AgentConversation 都用它：本地选过优先，否则跟随服务端活跃会话。
      activeSessionId: selectedSessionId ?? conversations.data?.activeSessionId ?? null,
      selectSession,
      createConversation,
      deleteConversation,
      // 页大小不参与查询键，只是每次多取一个步长。
      loadMore: () => setLimit((value) => value + initialLimit),
      ensureActiveSession,
      invalidateConversations,
    }),
    [
      conversations,
      createConversation,
      deleteConversation,
      ensureActiveSession,
      initialLimit,
      invalidateConversations,
      selectSession,
      selectedSessionId,
    ],
  );
}
