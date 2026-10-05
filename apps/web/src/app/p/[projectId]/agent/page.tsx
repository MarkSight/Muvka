"use client";

/**
 * Agent 控制台（整页）的 owner：左侧是共享的流式会话，右侧 rail 放会话历史、场景信息、
 * 流水线路线图与三个快捷动作。
 *
 * 数据通道：会话列表来自 `useAgentConversations(projectId)`（query key 以会话列表与项目 id 拼成，
 * 选中会话由该 hook 持久化到项目级 localStorage 键）；消息流由 `AgentConversation` 消费项目级
 * SSE，本文件不自己开流；rail 另查项目与概览两个 query；快捷动作只是把预置提示词交给会话，
 * 不发请求。
 * 状态集合：加载骨架由路由级 `loading.tsx` 承担；会话列表为空时历史面板留白；项目/概览未返回时
 * 路线图用场景登记的 `stages` 铺行、进度点按未知（灰点）渲染；没有空态与权限态分支。
 * 响应式：固定桌面双栏（`h-[calc(100vh-3rem)]` + `w-72` rail），没有断点分支，也没有触控专有分支。
 * 动画：只有 `transition-colors` 与加载指示器，无常驻动画。
 * 不变量：被 `src/components/agent/useAgentConversations.test.ts` 按源码文本扫描——本页不得出现
 * 会话持久化键的字面量与 `api<…>` 形态的会话创建调用，两者都归 `useAgentConversations`。
 */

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

/** 项目布局主区自带 `p-3 sm:p-6` 内边距；工具行要通栏，用负外边距抵掉。 */
const PAGE_TOOLBAR_BLEED = "-mx-3 -mt-3 sm:-mx-6 sm:-mt-6";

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

  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col">
      <PageToolbar title={t.agent} className={`shrink-0 ${PAGE_TOOLBAR_BLEED}`} />
      <div className="mt-3 flex min-h-0 flex-1 gap-4">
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
    <aside className="w-72 shrink-0 space-y-4 overflow-y-auto">
      <div className="panel space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-10 uppercase tracking-wide text-fg-subtle">{t.conversationHistory}</p>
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
                  onClick={() => selectSession(conversation.id)}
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

      <div className="panel space-y-2 p-3">
        <p className="text-10 uppercase tracking-wide text-fg-subtle">{t.roadmap}</p>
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
      </div>

      <div className="panel space-y-2 p-3">
        <p className="text-10 uppercase tracking-wide text-fg-subtle">{t.quickActions}</p>
        <div className="space-y-1.5">
          {quickActions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={!chat || chat.isStreaming}
              className="btn-ghost w-full justify-start text-left text-12 disabled:opacity-50"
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
