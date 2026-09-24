"use client";

import { ConnectionStatusLight } from "@/components/ConnectionStatusLight";
import { AgentChatPanel } from "@/components/agent/AgentChatPanel";
import { AgentSurfaceProvider } from "@/components/agent/AgentSurfaceContext";
import { ProjectChangeSubscriber } from "@/components/agent/ProjectChangeSubscriber";
import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { CommandPalette } from "@/components/workflow/CommandPalette";
import { WorkspaceSupport } from "@/components/workflow/WorkspaceSupport";
import { api } from "@/lib/api";
import { useDocumentBadge } from "@/lib/client/documentBadge";
import { GenerationStreamProvider } from "@/lib/client/generationStream";
import { projectStagePrimaryWarmupTarget, projectWarmupTargets } from "@/lib/client/projectWarmup";
import { useTaskNotifications } from "@/lib/client/taskNotifications";
import { useI18n } from "@/lib/i18n/provider";
import { stageIcon } from "@/lib/scenarios/icons";
import { type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, ListChecks, Search } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const params = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [todoOpen, setTodoOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const base = `/p/${params.projectId}`;
  useTaskNotifications(params.projectId);
  useDocumentBadge(params.projectId);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Warm the destination page's primary query on hover/focus. prefetchQuery
  // respects staleTime, so a fresh cache is left untouched.
  const prefetchStage = (stageId: string) => {
    const entry = projectStagePrimaryWarmupTarget(params.projectId, stageId);
    if (!entry) return;
    queryClient.prefetchQuery({ queryKey: entry.queryKey, queryFn: () => api(entry.url) });
  };

  // The project's scenario drives the workflow stages. The server resolves it
  // (admin override → builtin) and ships it with the project; while loading we
  // fall back to the builtin comic_drama composition (original fixed nav).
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
    if (!project.data) return;
    const apiTargets = warmupTargets.filter((target) => target.type === "api");
    const routeTargets = warmupTargets.filter((target) => target.type === "route");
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
            void fetch(target.url, { credentials: "same-origin" }).catch(() => undefined);
          },
          6_000 + index * 1_000,
        ),
      ),
    ];
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [project.data, queryClient, router, warmupTargets]);

  const nav = scenario.stages.map((stage) => ({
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
            <AppSidebar
              brand={
                <Link
                  href="/"
                  className="sidebar-item flex items-center gap-2 text-white"
                  title={t.appName}
                  aria-label={t.appName}
                >
                  <Home size={16} />
                  <span className="font-semibold" data-rail-collapsible>
                    {t.appName}
                  </span>
                </Link>
              }
              primaryAction={
                <button
                  type="button"
                  className="sidebar-item flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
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
                  className="sidebar-item flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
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
                      className={`sidebar-item flex items-center gap-2 rounded-md px-2 py-1.5 text-sm ${
                        pathname.startsWith(href)
                          ? "bg-accent/20 text-white"
                          : "text-zinc-400 hover:text-zinc-200"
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
            <main className="min-w-0 flex-1 overflow-y-auto p-3 pb-20 sm:p-6 sm:pb-20">
              {children}
            </main>
            {scenario.stages
              .filter((stage) => stage.panel)
              .some((stage) => pathname.startsWith(`${base}/${stage.id}`)) && (
              <AgentChatPanel projectId={params.projectId} />
            )}
            <CommandPalette
              projectId={params.projectId}
              open={paletteOpen}
              onOpenChange={setPaletteOpen}
            />
          </div>
        </WorkspaceSupport>
      </GenerationStreamProvider>
    </AgentSurfaceProvider>
  );
}
