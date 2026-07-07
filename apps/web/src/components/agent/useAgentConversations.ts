"use client";

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

export interface AgentConversationListItem {
  id: string;
  title: string;
  lastMessageAt: number;
  updatedAt: number;
}

interface ConversationsResponse {
  activeSessionId: string | null;
  conversations: AgentConversationListItem[];
  hasMore: boolean;
}

export function agentConversationSelectionKey(projectId: string): string {
  return `agentSelectedSession:${projectId}`;
}

export function useAgentConversations(projectId: string, initialLimit = 5) {
  const queryClient = useQueryClient();
  const [limit, setLimit] = useState(initialLimit);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectionKey = agentConversationSelectionKey(projectId);

  useEffect(() => {
    const saved = localStorage.getItem(selectionKey);
    if (saved) setSelectedSessionId(saved);
  }, [selectionKey]);

  const selectSession = useCallback(
    (id: string | null) => {
      setSelectedSessionId(id);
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
      if (selectedSessionId === deletedSessionId) selectSession(null);
      invalidateConversations();
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, deletedSessionId] });
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, "active"] });
    },
  });

  const ensureActiveSession = useCallback(async () => {
    const sessionId = selectedSessionId ?? conversations.data?.activeSessionId;
    if (sessionId) return sessionId;
    const created = await createConversation.mutateAsync();
    return created.sessionId;
  }, [conversations.data?.activeSessionId, createConversation, selectedSessionId]);

  return useMemo(
    () => ({
      conversations,
      selectedSessionId,
      activeSessionId: selectedSessionId ?? conversations.data?.activeSessionId ?? null,
      selectSession,
      createConversation,
      deleteConversation,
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
