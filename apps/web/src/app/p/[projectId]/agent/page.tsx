"use client";

import { AgentConversation, type AgentConversationApi } from "@/components/agent/AgentConversation";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { scenarioDisplayDescription, scenarioDisplayName } from "@/lib/scenarios/display";
import { stageIcon } from "@/lib/scenarios/icons";
import { type OverviewCountKey, type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus, Sparkles, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface ProjectInfo {
  id: string;
  name: string;
  projectType: string;
}

type OverviewCounts = Record<OverviewCountKey, number>;

/**
 * Full-page agent console — the scenario-level command center (not docked to a
 * single stage like the side panel). It hosts the shared streaming
 * conversation, plus a rail with the scenario's pipeline roadmap and
 * cross-stage orchestration quick-actions.
 */
export default function AgentPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [chat, setChat] = useState<AgentConversationApi | null>(null);
  // The selected conversation survives leaving and returning to the console:
  // it's component state (reset on remount), so without persistence the page
  // fell back to the server's "active" session — not necessarily the one the
  // user was viewing. Persist per project; restore on mount.
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectionKey = `agentSelectedSession:${projectId}`;
  useEffect(() => {
    const saved = localStorage.getItem(selectionKey);
    if (saved) setSelectedSessionId(saved);
  }, [selectionKey]);
  // Persist only through explicit selection (create/select/delete) so the
  // mount-time restore can never be clobbered by a blanket persist pass.
  const selectSession = useCallback(
    (id: string | null) => {
      setSelectedSessionId(id);
      if (id) localStorage.setItem(selectionKey, id);
      else localStorage.removeItem(selectionKey);
    },
    [selectionKey],
  );

  return (
    <div className="flex h-[calc(100vh-3rem)] gap-4">
      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <AgentConversation
          projectId={projectId}
          context={{ stage: "agent" }}
          sessionId={selectedSessionId}
          onReady={setChat}
        />
      </section>
      <ConsoleRail
        projectId={projectId}
        chat={chat}
        selectedSessionId={selectedSessionId}
        onSelectSession={selectSession}
      />
    </div>
  );
}

function ConsoleRail({
  projectId,
  chat,
  selectedSessionId,
  onSelectSession,
}: {
  projectId: string;
  chat: AgentConversationApi | null;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [conversationLimit, setConversationLimit] = useState(5);
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: ProjectInfo; scenario?: Scenario }>(`/api/projects/${projectId}`),
  });
  const overview = useQuery({
    queryKey: ["overview", projectId],
    queryFn: () => api<{ counts: OverviewCounts }>(`/api/projects/${projectId}/overview`),
  });
  const conversations = useQuery({
    // Do NOT include conversationLimit in the key: invalidateQueries uses
    // prefix matching, so a limit-keyed entry would be missed by the
    // invalidation calls in onSuccess below.
    queryKey: ["agent-conversations", projectId],
    queryFn: () =>
      api<{
        activeSessionId: string | null;
        conversations: { id: string; title: string; lastMessageAt: number; updatedAt: number }[];
        hasMore: boolean;
      }>(`/api/projects/${projectId}/agent/conversations?limit=${conversationLimit}`),
  });
  const createConversation = useMutation({
    mutationFn: () =>
      api<{ sessionId: string }>(`/api/projects/${projectId}/agent/conversations`, {
        method: "POST",
      }),
    onSuccess: (data) => {
      onSelectSession(data.sessionId);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
    },
  });
  const deleteConversation = useMutation({
    mutationFn: (sessionId: string) =>
      api(`/api/projects/${projectId}/agent/conversations/${sessionId}`, { method: "DELETE" }),
    onSuccess: (_data, deletedSessionId) => {
      if (selectedSessionId === deletedSessionId) onSelectSession(null);
      queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
      // Invalidate both the deleted session's history and the active session
      // key so neither the panel nor any history view shows stale data.
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, deletedSessionId] });
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, "active"] });
    },
  });

  const scenario = project.data?.scenario ?? getScenario(project.data?.project.projectType);
  const counts = overview.data?.counts;
  const base = `/p/${projectId}`;

  const quickActions: { label: string; prompt: string }[] = [
    { label: t.qaNext, prompt: t.qaNextPrompt },
    { label: t.qaPlan, prompt: t.qaPlanPrompt },
    { label: t.qaReview, prompt: t.qaReviewPrompt },
  ];

  return (
    <aside className="w-72 shrink-0 space-y-4 overflow-y-auto">
      <div className="panel space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[10px] uppercase tracking-wide text-zinc-500">对话历史</p>
          <button
            type="button"
            className="btn-ghost p-1.5"
            title="新对话"
            aria-label="新对话"
            disabled={createConversation.isPending}
            onClick={() => createConversation.mutate()}
          >
            <Plus size={14} />
          </button>
        </div>
        <div className="space-y-1">
          {(conversations.data?.conversations ?? []).map((conversation) => {
            const selected =
              selectedSessionId === conversation.id ||
              (!selectedSessionId && conversations.data?.activeSessionId === conversation.id);
            return (
              <div key={conversation.id} className="flex items-center gap-1">
                <button
                  type="button"
                  className={`min-w-0 flex-1 rounded-md px-2 py-1.5 text-left text-xs ${
                    selected
                      ? "bg-accent/20 text-white"
                      : "text-zinc-400 hover:bg-surface/60 hover:text-zinc-200"
                  }`}
                  title={conversation.title}
                  onClick={() => onSelectSession(conversation.id)}
                >
                  <span className="block truncate">{conversation.title}</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost p-1 text-zinc-500 hover:text-red-300"
                  title="删除对话"
                  aria-label="删除对话"
                  disabled={deleteConversation.isPending}
                  onClick={() => {
                    if (window.confirm(`确认删除对话「${conversation.title}」？`)) {
                      deleteConversation.mutate(conversation.id);
                    }
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            );
          })}
          {conversations.data?.hasMore && (
            <button
              type="button"
              className="btn-ghost w-full justify-center text-xs"
              onClick={() => setConversationLimit((n) => n + 5)}
            >
              <MoreHorizontal size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="panel space-y-1 p-3">
        <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t.scenarioLabel}</span>
        <p className="text-sm font-semibold text-white">
          {scenarioDisplayName(scenario, t as Record<string, string>)}
        </p>
        <p className="text-xs text-zinc-400">
          {scenarioDisplayDescription(scenario, t as Record<string, string>)}
        </p>
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-[10px] uppercase tracking-wide text-zinc-500">{t.roadmap}</p>
        <div className="space-y-0.5">
          {scenario.stages
            .filter((stage) => stage.id !== "agent" && stage.id !== "skills")
            .map((stage) => {
              const Icon = stageIcon(stage.icon);
              const started = stage.countKey && counts ? counts[stage.countKey] > 0 : null;
              return (
                <Link
                  key={stage.id}
                  href={`${base}/${stage.id}`}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:bg-surface/60 hover:text-zinc-200"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      started === null ? "bg-zinc-700" : started ? "bg-emerald-500" : "bg-zinc-600"
                    }`}
                  />
                  <Icon size={14} />
                  <span className="flex-1 truncate">{t[stage.labelKey as keyof typeof t]}</span>
                  {stage.countKey && counts ? (
                    <span className="text-[10px] text-zinc-500">{counts[stage.countKey]}</span>
                  ) : null}
                </Link>
              );
            })}
        </div>
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-[10px] uppercase tracking-wide text-zinc-500">{t.quickActions}</p>
        <div className="space-y-1.5">
          {quickActions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={!chat}
              className="btn-ghost w-full justify-start text-left text-xs disabled:opacity-50"
              onClick={() => chat?.ask(action.prompt)}
            >
              <Sparkles size={13} />
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </aside>
  );
}
