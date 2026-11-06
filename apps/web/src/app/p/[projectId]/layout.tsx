"use client";

/**
 * 项目工作区的布局壳：侧栏导航、工作流待办入口、命令面板、Agent 侧面板挂载点，以及首屏预热。
 *
 * 数据通道：`project` 查询（项目 + 服务端解析好的场景）决定导航项；服务端没带场景时按
 * `projectType` 取内置组合，未知类型回落到 comic_drama。导航项再按身份过一层：目录里标了
 * `adminOnly` 的阶段（「技能」）只对系统管理员渲染，身份读共享的 `["me"]` owner。下游数据的实时性
 * 各有 owner：长文本流由 `GenerationStreamProvider` 开一条项目级 SSE，任务轮询归
 * `ConnectionStatusLight`，本文件只承接它们，不自己订阅任务或开流。
 * 状态集合：不渲染加载骨架与空态——页面内容由子段负责；`WorkspaceSupport` 带 `key={projectId}`，
 * 切项目时它的子树（含工作流待办面板）整体重建，不复用上一个项目的内部状态。
 * 响应式：桌面外壳固定 `h-screen`，主区留白 `p-3 pb-20 sm:p-6 sm:pb-20`（底部留白给反馈条让位）；
 * 窄屏（< 768px）侧栏收进 `SidebarDrawer`（页头汉堡按钮打开），正文用满宽并给固定页头让出 `pt-14`；
 * 侧栏折叠态是 64px 图标列，折叠状态与宽度归 `components/shell/sidebarCollapse.ts` 与
 * `AppSidebar`，本文件只把 `data-rail-collapsible` 这类标记交给插槽。
 * 动画：本文件不含动画；侧栏宽度过渡写在 `globals.css`，那里同时尊重 `prefers-reduced-motion`。
 * 不变量：被 `layout.integration.test.tsx`、`progressiveLoading.test.ts`、
 * `projectLayoutWorkflow.test.tsx`、`resultVisualSystem.test.ts` 按源码文本扫描——不得出现事件源
 * 的构造调用（开流归 `GenerationStreamProvider`）、不得订阅活动任务键（归
 * `ConnectionStatusLight`），也不得使用结果层语义类（界面外壳保持中性）。预热节奏由
 * `progressiveLoading.test.ts` 锁定。
 */

import { ConnectionStatusLight } from "@/components/ConnectionStatusLight";
import { AgentChatPanel } from "@/components/agent/AgentChatPanel";
import { AgentSurfaceProvider } from "@/components/agent/AgentSurfaceContext";
import { ProjectChangeSubscriber } from "@/components/agent/ProjectChangeSubscriber";
import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { SidebarDrawer } from "@/components/shell/SidebarDrawer";
import { useIsDrawerViewport } from "@/components/shell/sidebarCollapse";
import {
  OPEN_TERM_REPLACE_EVENT,
  ProjectTermReplaceDialog,
} from "@/components/textReplace/ProjectTermReplaceDialog";
import { CommandPalette } from "@/components/workflow/CommandPalette";
import { WorkspaceSupport } from "@/components/workflow/WorkspaceSupport";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import { useDocumentBadge } from "@/lib/client/documentBadge";
import { GenerationStreamProvider } from "@/lib/client/generationStream";
import { projectStagePrimaryWarmupTarget, projectWarmupTargets } from "@/lib/client/projectWarmup";
import { useSystemNotifications } from "@/lib/client/systemNotifications";
import { useI18n } from "@/lib/i18n/provider";
import { isStageVisibleTo } from "@/lib/scenarios/catalog";
import { stageIcon } from "@/lib/scenarios/icons";
import { type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, ListChecks, Search } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

/**
 * 项目工作区布局：`/p/<projectId>` 下所有页面的外壳。
 *
 * 承载项目级 provider（Agent 表面、生成流、变更订阅）、工作流待办与命令面板，并把侧栏导航按
 * 场景的 stage 列表渲染出来；Agent 侧面板只在当前 stage 声明了 `panel` 时挂载。
 */
export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const params = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [todoOpen, setTodoOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 项目级术语替换对话框：命令面板与小说页 / 剧本页工具栏经窗口事件打开，不共享状态
  const [termReplaceOpen, setTermReplaceOpen] = useState(false);
  const paletteCommands = useMemo(
    () => [
      {
        id: "command-term-replace",
        title: t.termReplaceCommand,
        run: () => setTermReplaceOpen(true),
      },
    ],
    [t],
  );
  // 窄屏侧栏收进抽屉；固定页头占 h-11，正文要让位
  const drawerMode = useIsDrawerViewport();
  const base = `/p/${params.projectId}`;
  // 身份走共享 owner（`["me"]`，与账户区同一份缓存，不额外发请求）；导航据此过滤管理员专属阶段。
  // 管理员的用户预览态下服务端已把 role 降级成 `user`，所以预览时导航与普通用户一致。
  const me = useCurrentUser();
  useSystemNotifications(params.projectId);
  useDocumentBadge(params.projectId);

  useEffect(() => {
    const onOpen = () => setTermReplaceOpen(true);
    window.addEventListener(OPEN_TERM_REPLACE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TERM_REPLACE_EVENT, onOpen);
  }, []);

  useEffect(() => {
    // Cmd/Ctrl+K 打开命令面板；监听挂在 window 上，卸载时移除
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 悬停/聚焦导航项时预热目标页的主查询。`prefetchQuery` 会遵守 staleTime，缓存还新鲜就不发请求。
  const prefetchStage = (stageId: string) => {
    const entry = projectStagePrimaryWarmupTarget(params.projectId, stageId);
    if (!entry) return;
    queryClient.prefetchQuery({ queryKey: entry.queryKey, queryFn: () => api(entry.url) });
  };

  // 项目的场景决定工作流 stage 列表。服务端已解析好（admin 覆盖 → 内置）随项目下发；
  // 还没到或缺失时回落到内置 comic_drama 组合（即最早的固定导航）。
  const project = useQuery({
    queryKey: ["project", params.projectId],
    queryFn: () =>
      api<{ project: { projectType: string }; scenario?: Scenario }>(
        `/api/projects/${params.projectId}`,
      ),
  });
  const scenario = project.data?.scenario ?? getScenario(project.data?.project.projectType);
  const warmupTargets = useMemo(
    () =>
      projectWarmupTargets(
        params.projectId,
        scenario.stages.map((stage) => stage.id),
      ),
    [params.projectId, scenario.stages],
  );

  useEffect(() => {
    // 项目数据到了才开始预热（时间点从这一刻算）。
    if (!project.data) return;
    const apiTargets = warmupTargets.filter((target) => target.type === "api");
    const routeTargets = warmupTargets.filter((target) => target.type === "route");
    // 顺序是有意的：先 600ms 起把各 stage 的主查询依次预热（每条错开 250ms），首屏才用得上；
    // 路由预热等到 6s 之后（每条错开 1s），不和首屏抢带宽。staleTime 与 AppProviders 的默认值
    // 一致，否则刚预热完就被判过期。
    const timers = [
      ...apiTargets.map((target, index) =>
        window.setTimeout(
          () => {
            queryClient.prefetchQuery({
              queryKey: target.queryKey,
              queryFn: () => api(target.url),
              staleTime: 5 * 60_000,
            });
          },
          600 + index * 250,
        ),
      ),
      ...routeTargets.map((target, index) =>
        window.setTimeout(
          () => {
            router.prefetch(target.url);
            // 再发一次真实请求，让服务端把该路由的渲染结果也暖上；预热失败不算错误，忽略。
            void fetch(target.url, { credentials: "same-origin" }).catch(() => undefined);
          },
          6_000 + index * 1_000,
        ),
      ),
    ];
    // 依赖变化或卸载时清掉还没触发的定时器，避免给上一个项目继续预热
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [project.data, queryClient, router, warmupTargets]);

  const nav = scenario.stages
    // 管理员专属阶段（如「技能」）不进普通用户的导航；标记定义在 `lib/scenarios/catalog.ts`，
    // 这里只按身份过滤。加载中 role 还没到，按非管理员处理——宁可晚一步出现，也不让普通用户先看到再消失。
    .filter((stage) => isStageVisibleTo(stage.id, me.data?.user?.role === "admin"))
    .map((stage) => ({
      // 路由段就是 stage id；label 走字典，图标经 stageIcon 映射
      id: stage.id,
      href: `${base}/${stage.id}`,
      label: t[stage.labelKey as keyof typeof t],
      icon: stageIcon(stage.icon),
    }));

  return (
    <AgentSurfaceProvider projectId={params.projectId}>
      <GenerationStreamProvider projectId={params.projectId}>
        <ProjectChangeSubscriber projectId={params.projectId} />
        <WorkspaceSupport
          key={params.projectId}
          projectId={params.projectId}
          entryStageId={scenario.entryStageId}
          requestedTodo={todoOpen}
          onTodoHandled={() => setTodoOpen(false)}
        >
          <div className="flex h-screen overflow-hidden">
            <SidebarDrawer resetKey={pathname}>
              <AppSidebar
                collapsible={!drawerMode}
                brand={
                  <Link
                    href="/"
                    className="sidebar-item flex items-center gap-2 text-fg-heading"
                    title={t.appName}
                    aria-label={t.appName}
                  >
                    <Home size={16} />
                    <span className="font-display font-medium" data-rail-collapsible>
                      {t.appName}
                    </span>
                  </Link>
                }
                primaryAction={
                  <button
                    type="button"
                    className="sidebar-item flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-14 text-fg-muted hover:text-fg"
                    onClick={() => setTodoOpen((open) => !open)}
                    title={t.workflowTodoTitle}
                    aria-label={t.workflowTodoTitle}
                  >
                    <ListChecks size={15} />
                    <span data-rail-collapsible>{t.workflowTodoTitle}</span>
                  </button>
                }
                search={
                  <button
                    type="button"
                    className="sidebar-item flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-14 text-fg-muted hover:text-fg"
                    onClick={() => setPaletteOpen(true)}
                    title={t.workflowCommandOpen}
                    aria-label={t.workflowCommandOpen}
                  >
                    <Search size={15} />
                    <span data-rail-collapsible>{t.workflowCommandOpen}</span>
                  </button>
                }
                navigation={
                  <nav className="space-y-1">
                    {nav.map(({ id, href, label, icon: Icon }) => (
                      <Link
                        key={href}
                        href={href}
                        onMouseEnter={() => prefetchStage(id)}
                        onFocus={() => prefetchStage(id)}
                        title={label}
                        aria-label={label}
                        className={`sidebar-item flex items-center gap-2 rounded-full px-2 py-1.5 text-14 ${
                          pathname.startsWith(href)
                            ? "bg-accent-soft text-fg-heading"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        <Icon size={15} />
                        <span
                          className="truncate overflow-hidden whitespace-nowrap"
                          data-rail-collapsible
                        >
                          {label}
                        </span>
                      </Link>
                    ))}
                  </nav>
                }
                status={<ConnectionStatusLight projectId={params.projectId} />}
                account={<AccountDock projectId={params.projectId} />}
              />
            </SidebarDrawer>
            <main
              className={`min-w-0 flex-1 overflow-y-auto p-3 pb-20 sm:p-6 sm:pb-20 ${drawerMode ? "pt-14" : ""}`}
            >
              {children}
            </main>
            {scenario.stages
              // 只有声明了 `panel` 的 stage 才挂 Agent 侧面板，避免每条路由都开一个会话面板
              .filter((stage) => stage.panel)
              .some((stage) => pathname.startsWith(`${base}/${stage.id}`)) && (
              <AgentChatPanel projectId={params.projectId} />
            )}
            <CommandPalette
              projectId={params.projectId}
              open={paletteOpen}
              onOpenChange={setPaletteOpen}
              commands={paletteCommands}
            />
            {/* 打开时才挂载：每次打开都是干净的搜索状态；带 key，切项目不带着上一个项目的结果 */}
            {termReplaceOpen ? (
              <ProjectTermReplaceDialog
                key={params.projectId}
                projectId={params.projectId}
                open
                onClose={() => setTermReplaceOpen(false)}
              />
            ) : null}
          </div>
        </WorkspaceSupport>
      </GenerationStreamProvider>
    </AgentSurfaceProvider>
  );
}
