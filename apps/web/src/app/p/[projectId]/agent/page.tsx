"use client";

/** 对话占据主区。打开历史后可切换会话、查看场景进度和运行快捷操作。 */

import { useConfirm } from "@/components/ConfirmDialog";
import { formatRecordTime } from "@/components/TaskMetadata";
import { AgentConversation, type AgentConversationApi } from "@/components/agent/AgentConversation";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { scenarioDisplayDescription, scenarioDisplayName } from "@/lib/scenarios/display";
import { stageIcon } from "@/lib/scenarios/icons";
import { type OverviewCountKey, type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useQuery } from "@tanstack/react-query";
import { History, MoreHorizontal, Plus, Sparkles, Trash2 } from "lucide-react";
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
 * 场景级 Agent 控制台整页（与 stage 侧面板 `AgentChatPanel` 不同，不挂在某一阶段上）。
 *
 * 承载一个共享的流式会话，右侧 rail 给场景流水线路线图与跨阶段快捷动作。
 * 会话对象在 `onReady` 时落到 `chat`，rail 里的快捷动作在流进行中禁用。
 */
export default function AgentPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const [chat, setChat] = useState<AgentConversationApi | null>(null);
  const agentConversations = useAgentConversations(projectId);

  // 选中会话与 URL 搜索参数双向同步。首次同步只在挂载时跑一次：URL 只是初始会话的来源，
  // 之后会话切换由下面那个 effect 写回 URL。
  const sessionParam = searchParams?.get("session");
  const selectSession = agentConversations.selectSession;
  const initialSessionRef = useRef(sessionParam);
  useEffect(() => {
    const initial = initialSessionRef.current;
    initialSessionRef.current = null;
    if (initial && initial !== agentConversations.selectedSessionId) {
      selectSession(initial);
    }
    // 初始同步只在挂载时执行一次；会话切换的反向同步由下方 effect 负责。
  }, [agentConversations.selectedSessionId, selectSession]);
  // 反向同步：选中的会话变化后改写 URL，用 `replaceState` 不新增历史记录，也不触发路由跳转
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

  const [toolsOpen, setToolsOpen] = useState(false);
  return (
    <div className="stage-screen agent-screen">
      <PageToolbar
        title={t.agent}
        bleed
        actions={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={agentConversations.createConversation.isPending}
              onClick={() => agentConversations.createConversation.mutate()}
            >
              <Plus size={15} aria-hidden="true" /> {t.newConversation}
            </button>
            <button
              type="button"
              className="btn btn-outline agent-tools-toggle"
              aria-expanded={toolsOpen}
              aria-controls="agent-console-tools"
              onClick={() => setToolsOpen(!toolsOpen)}
            >
              <History size={15} aria-hidden="true" />
              {t.conversationHistory}
            </button>
          </>
        }
      />
      <div className="agent-workbench" data-tools-open={toolsOpen}>
        <section className="panel agent-conversation-stage">
          <AgentConversation
            projectId={projectId}
            context={{ stage: "agent" }}
            sessionId={agentConversations.activeSessionId}
            onReady={setChat}
            onSessionBranched={selectSession}
          />
        </section>
        {toolsOpen && (
          <ConsoleRail
            projectId={projectId}
            chat={chat}
            agentConversations={agentConversations}
            onReturn={() => setToolsOpen(false)}
          />
        )}
      </div>
    </div>
  );
}

/**
 * 右侧 rail：会话历史（新建 / 切换 / 删除）、场景说明、流水线路线图与三个快捷动作。
 *
 * 项目信息与概览计数各查各的，任一个没返回只影响对应的那块面板，不阻塞会话本身。
 * 删除会话走确认框；快捷动作在会话未就绪或正在流式输出时禁用，避免打断当前回答。
 */
function ConsoleRail({
  projectId,
  chat,
  agentConversations,
  onReturn,
}: {
  projectId: string;
  chat: AgentConversationApi | null;
  onReturn: () => void;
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
  const { conversations, selectedSessionId, selectSession, deleteConversation } =
    agentConversations;

  // 服务端通常随项目下发 scenario；没有时按 projectType 取内置组合，未知类型回落到 comic_drama
  const scenario = project.data?.scenario ?? getScenario(project.data?.project.projectType);
  const counts = overview.data?.counts;
  const base = `/p/${projectId}`;

  const quickActions: { label: string; prompt: string }[] = [
    // 提示词文案来自字典（`t.qa*Prompt`），模板本体不在这页维护
    { label: t.qaNext, prompt: t.qaNextPrompt },
    { label: t.qaPlan, prompt: t.qaPlanPrompt },
    { label: t.qaReview, prompt: t.qaReviewPrompt },
  ];

  return (
    <aside id="agent-console-tools" className="agent-console-tools" aria-label={t.studioTools}>
      <div className="panel space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="stage-section-label">{t.conversationHistory}</h2>
        </div>
        <div className="space-y-1">
          {(conversations.data?.conversations ?? []).map((conversation) => {
            const selected =
              // 没显式选过会话时把服务端的 activeSessionId 当作选中，首屏才有高亮
              selectedSessionId === conversation.id ||
              (!selectedSessionId && conversations.data?.activeSessionId === conversation.id);
            return (
              <div key={conversation.id} className="flex items-center gap-1">
                <button
                  type="button"
                  className={`min-w-0 flex-1 rounded-lg px-2 py-1.5 text-left text-12 transition-colors ${
                    selected
                      ? "bg-accent-soft text-accent-fg"
                      : "text-fg-muted hover:bg-hover-panel hover:text-fg"
                  }`}
                  title={conversation.title}
                  onClick={() => {
                    selectSession(conversation.id);
                    onReturn();
                  }}
                >
                  <span className="block truncate">{conversation.title}</span>
                  <span className="block text-10 text-fg-subtle">
                    {formatRecordTime(
                      // 没有消息时间（如空会话）就退回记录更新时间
                      conversation.lastMessageAt || conversation.updatedAt,
                      locale,
                      t.uiNotRecorded,
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-ghost p-1 text-fg-subtle hover:text-status-danger-fg"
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
              className="btn-ghost w-full justify-center text-12"
              onClick={agentConversations.loadMore}
            >
              {/* 历史分页：首屏只取 5 条，点一次多取 5 条 */}
              <MoreHorizontal size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="panel space-y-1 p-3">
        <span className="text-10 uppercase tracking-wide text-fg-subtle">{t.scenarioLabel}</span>
        <p className="text-14 font-medium text-fg-heading">
          {scenarioDisplayName(scenario, t as Record<string, string>)}
        </p>
        <p className="text-12 text-fg-muted">
          {scenarioDisplayDescription(scenario, t as Record<string, string>)}
        </p>
      </div>

      <details className="panel space-y-2 p-3">
        <summary className="stage-disclosure-title">{t.roadmap}</summary>
        <div className="space-y-0.5">
          {scenario.stages
            // 不列 agent（就是本页）与 skills（没有 countKey，在进度列表里只能显示灰点）
            .filter((stage) => stage.id !== "agent" && stage.id !== "skills")
            .map((stage) => {
              const Icon = stageIcon(stage.icon);
              // counts 未返回时保持 null，圆点走中性灰；不要当成「未开始」
              const started = stage.countKey && counts ? counts[stage.countKey] > 0 : null;
              return (
                <Link
                  key={stage.id}
                  href={`${base}/${stage.id}`}
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-14 text-fg-muted transition-colors hover:bg-hover-panel hover:text-fg"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      started === null
                        ? "bg-line"
                        : started
                          ? "bg-status-success"
                          : "bg-line-strong"
                    }`}
                  />
                  <Icon size={14} />
                  <span className="flex-1 truncate">{t[stage.labelKey as keyof typeof t]}</span>
                  {stage.countKey && counts ? (
                    <span className="text-10 text-fg-subtle">{counts[stage.countKey]}</span>
                  ) : null}
                </Link>
              );
            })}
        </div>
      </details>

      <div className="panel space-y-2 p-3">
        <h2 className="stage-section-label">{t.quickActions}</h2>
        <div className="space-y-1.5">
          {quickActions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={!chat || chat.isStreaming}
              className="btn-ghost w-full justify-start text-left text-12 disabled:opacity-50"
              onClick={() => {
                chat?.ask(action.prompt);
                onReturn();
              }}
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
