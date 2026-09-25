"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { formatRecordTime } from "@/components/TaskMetadata";
import { AgentConversation, type AgentConversationApi } from "@/components/agent/AgentConversation";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { scenarioDisplayDescription, scenarioDisplayName } from "@/lib/scenarios/display";
import { stageIcon } from "@/lib/scenarios/icons";
import { type OverviewCountKey, type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Plus, Sparkles, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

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
  const searchParams = useSearchParams();
  const [chat, setChat] = useState<AgentConversationApi | null>(null);
  const agentConversations = useAgentConversations(projectId);

  // Sync selected session to/from URL search params. Runs once on mount by
  // design: the URL is the initial-session source of truth only.
  const sessionParam = searchParams?.get("session");
  const selectSession = agentConversations.selectSession;
  const initialSessionRef = useRef(sessionParam);
  useEffect(() => {
    const initial = initialSessionRef.current;
    if (initial && initial !== agentConversations.selectedSessionId) {
      selectSession(initial);
    }
    // 初始同步只在挂载时执行一次；会话切换的反向同步由下方 effect 负责。
  }, [agentConversations.selectedSessionId, selectSession]);
  useEffect(() => {
    if (
      agentConversations.selectedSessionId &&
      agentConversations.selectedSessionId !== sessionParam
    ) {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      params.set("session", agentConversations.selectedSessionId);
      window.history.replaceState(null, "", `?${params.toString()}`);
    }
  }, [agentConversations.selectedSessionId, searchParams, sessionParam]);

  return (
    <div className="flex h-[calc(100vh-3rem)] gap-4">
      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <AgentConversation
          projectId={projectId}
          context={{ stage: "agent" }}
          sessionId={agentConversations.activeSessionId}
          onReady={setChat}
        />
      </section>
      <ConsoleRail projectId={projectId} chat={chat} agentConversations={agentConversations} />
    </div>
  );
}

function ConsoleRail({
  projectId,
  chat,
  agentConversations,
}: {
  projectId: string;
  chat: AgentConversationApi | null;
  agentConversations: ReturnType<typeof useAgentConversations>;
}) {
  const { t, locale } = useI18n();
  const { confirm, dialog } = useConfirm();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: ProjectInfo; scenario?: Scenario }>(`/api/projects/${projectId}`),
  });
  const overview = useQuery({
    queryKey: ["overview", projectId],
    queryFn: () => api<{ counts: OverviewCounts }>(`/api/projects/${projectId}/overview`),
  });
  const {
    conversations,
    selectedSessionId,
    selectSession,
    createConversation,
    deleteConversation,
  } = agentConversations;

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
          <p className="text-10 uppercase tracking-wide text-zinc-500">{t.conversationHistory}</p>
          <button
            type="button"
            className="btn-ghost p-1.5"
            title={t.newConversation}
            aria-label={t.newConversation}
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
                  className={`min-w-0 flex-1 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                    selected
                      ? "bg-accent-soft text-accent-fg"
                      : "text-zinc-400 hover:bg-hover-panel hover:text-zinc-200"
                  }`}
                  title={conversation.title}
                  onClick={() => selectSession(conversation.id)}
                >
                  <span className="block truncate">{conversation.title}</span>
                  <span className="block text-10 text-zinc-500">
                    {formatRecordTime(
                      conversation.lastMessageAt || conversation.updatedAt,
                      locale,
                      t.uiNotRecorded,
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-ghost p-1 text-zinc-500 hover:text-status-danger-fg"
                  title={t.deleteConversation}
                  aria-label={t.deleteConversation}
                  disabled={deleteConversation.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: t.deleteConversation,
                        message: `${t.deleteConversationConfirm}\n${conversation.title}`,
                        confirmLabel: t.delete,
                        destructive: true,
                      })
                    )
                      deleteConversation.mutate(conversation.id);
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
              onClick={agentConversations.loadMore}
            >
              <MoreHorizontal size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="panel space-y-1 p-3">
        <span className="text-10 uppercase tracking-wide text-zinc-500">{t.scenarioLabel}</span>
        <p className="text-sm font-medium text-white">
          {scenarioDisplayName(scenario, t as Record<string, string>)}
        </p>
        <p className="text-xs text-zinc-400">
          {scenarioDisplayDescription(scenario, t as Record<string, string>)}
        </p>
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-10 uppercase tracking-wide text-zinc-500">{t.roadmap}</p>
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
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-zinc-400 transition-colors hover:bg-hover-panel hover:text-zinc-200"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      started === null
                        ? "bg-zinc-700"
                        : started
                          ? "bg-status-success"
                          : "bg-zinc-600"
                    }`}
                  />
                  <Icon size={14} />
                  <span className="flex-1 truncate">{t[stage.labelKey as keyof typeof t]}</span>
                  {stage.countKey && counts ? (
                    <span className="text-10 text-zinc-500">{counts[stage.countKey]}</span>
                  ) : null}
                </Link>
              );
            })}
        </div>
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-10 uppercase tracking-wide text-zinc-500">{t.quickActions}</p>
        <div className="space-y-1.5">
          {quickActions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={!chat || chat.isStreaming}
              className="btn-ghost w-full justify-start text-left text-xs disabled:opacity-50"
              onClick={() => chat?.ask(action.prompt)}
            >
              <Sparkles size={13} />
              {action.label}
            </button>
          ))}
        </div>
      </div>

      {dialog}
    </aside>
  );
}
