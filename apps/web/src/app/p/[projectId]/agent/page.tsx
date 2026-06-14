"use client";

import { AgentConversation, type AgentConversationApi } from "@/components/agent/AgentConversation";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { type OverviewCountKey, getScenario } from "@/lib/scenarios/registry";
import { stageIcon } from "@/lib/scenarios/icons";
import { useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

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

  return (
    <div className="flex h-[calc(100vh-3rem)] gap-4">
      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <AgentConversation projectId={projectId} onReady={setChat} />
      </section>
      <ConsoleRail projectId={projectId} chat={chat} />
    </div>
  );
}

function ConsoleRail({
  projectId,
  chat,
}: {
  projectId: string;
  chat: AgentConversationApi | null;
}) {
  const { t } = useI18n();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: ProjectInfo }>(`/api/projects/${projectId}`),
  });
  const overview = useQuery({
    queryKey: ["overview", projectId],
    queryFn: () => api<{ counts: OverviewCounts }>(`/api/projects/${projectId}/overview`),
  });

  const scenario = getScenario(project.data?.project.projectType);
  const counts = overview.data?.counts;
  const base = `/p/${projectId}`;

  const quickActions: { label: string; prompt: string }[] = [
    { label: t.qaNext, prompt: t.qaNextPrompt },
    { label: t.qaPlan, prompt: t.qaPlanPrompt },
    { label: t.qaReview, prompt: t.qaReviewPrompt },
  ];

  return (
    <aside className="w-72 shrink-0 space-y-4 overflow-y-auto">
      <div className="panel space-y-1 p-3">
        <span className="text-[10px] uppercase tracking-wide text-zinc-500">{t.scenarioLabel}</span>
        <p className="text-sm font-semibold text-white">{t[scenario.nameKey as keyof typeof t]}</p>
        <p className="text-xs text-zinc-400">{t[scenario.descriptionKey as keyof typeof t]}</p>
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-[10px] uppercase tracking-wide text-zinc-500">{t.roadmap}</p>
        <div className="space-y-0.5">
          {scenario.stages
            .filter((stage) => stage.id !== "agent")
            .map((stage) => {
              const Icon = stageIcon(stage.icon);
              const started =
                stage.countKey && counts ? counts[stage.countKey] > 0 : null;
              return (
                <Link
                  key={stage.id}
                  href={`${base}/${stage.id}`}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:bg-surface/60 hover:text-zinc-200"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      started === null
                        ? "bg-zinc-700"
                        : started
                          ? "bg-emerald-500"
                          : "bg-zinc-600"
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
