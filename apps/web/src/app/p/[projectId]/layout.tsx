"use client";

import { AdminPreview } from "@/components/AdminPreview";
import { AgentChatPanel } from "@/components/agent/AgentChatPanel";
import { AgentSurfaceProvider } from "@/components/agent/AgentSurfaceContext";
import { ProjectChangeSubscriber } from "@/components/agent/ProjectChangeSubscriber";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { CommandPalette } from "@/components/workflow/CommandPalette";
import { WorkspaceSupport } from "@/components/workflow/WorkspaceSupport";
import { api } from "@/lib/api";
import { activitySnapshot, isActivityBusy, subscribeActivity } from "@/lib/client/activity";
import { useDocumentBadge } from "@/lib/client/documentBadge";
import { GenerationStreamProvider } from "@/lib/client/generationStream";
import { projectStagePrimaryWarmupTarget, projectWarmupTargets } from "@/lib/client/projectWarmup";
import { useTaskNotifications } from "@/lib/client/taskNotifications";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { stageIcon } from "@/lib/scenarios/icons";
import { type Scenario, getScenario } from "@/lib/scenarios/registry";
import { useTheme } from "@/lib/theme/provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, ListChecks, Moon, Search, Settings, Sun } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { busyKindsFromTasks, connectionEntries } from "./connectionIndicators";

interface ConnectionStatus {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const params = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [settingsOpen, setSettingsOpen] = useState(false);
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
            <aside className="flex h-screen w-40 shrink-0 lg:w-52 flex-col overflow-y-auto border-r border-edge bg-panel p-3">
              <Link href="/" className="mb-4 flex items-center gap-2 px-2 text-white">
                <Home size={16} />
                <span className="font-semibold">{t.appName}</span>
              </Link>
              <div className="mb-3 space-y-1 border-b border-edge pb-3">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
                  onClick={() => setTodoOpen((open) => !open)}
                >
                  <ListChecks size={15} />
                  <span>{t.workflowTodoTitle}</span>
                </button>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
                  onClick={() => setPaletteOpen(true)}
                >
                  <Search size={15} />
                  <span>{t.workflowCommandOpen}</span>
                </button>
              </div>
              <nav className="flex-1 space-y-1">
                {nav.map(({ id, href, label, icon: Icon }) => (
                  <Link
                    key={href}
                    href={href}
                    onMouseEnter={() => prefetchStage(id)}
                    onFocus={() => prefetchStage(id)}
                    className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-sm ${
                      pathname.startsWith(href)
                        ? "bg-accent/20 text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <Icon size={15} />
                    <span className="truncate overflow-hidden whitespace-nowrap">{label}</span>
                  </Link>
                ))}
              </nav>

              <button
                type="button"
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
                onClick={() => setSettingsOpen(true)}
              >
                <Settings size={15} />
                {t.settings}
              </button>

              <button
                type="button"
                className="mt-1 flex items-center justify-between rounded-md px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200"
                onClick={toggleTheme}
                aria-label={t.theme}
                title={t.theme}
              >
                <span className="flex items-center gap-2">
                  {theme === "dark" ? <Moon size={15} /> : <Sun size={15} />}
                  {t.theme}
                </span>
                <span className="text-xs text-zinc-500">
                  {theme === "dark" ? t.themeDark : t.themeLight}
                </span>
              </button>

              <select
                className="input mt-2 py-1 text-xs"
                aria-label={t.language}
                value={locale}
                onChange={(e) => setLocale(e.target.value as Locale)}
              >
                {LOCALES.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>

              <ConnectionDots projectId={params.projectId} />
              <AdminPreview />
            </aside>
            <main className="min-w-0 flex-1 overflow-y-auto p-3 pb-20 sm:p-6 sm:pb-20">
              {children}
            </main>
            {scenario.stages
              .filter((stage) => stage.panel)
              .some((stage) => pathname.startsWith(`${base}/${stage.id}`)) && (
              <AgentChatPanel projectId={params.projectId} />
            )}
            <SettingsModal
              projectId={params.projectId}
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
            />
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

/** Small system connection indicators under the language setting. */
function ConnectionDots({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const activity = useSyncExternalStore(subscribeActivity, activitySnapshot, activitySnapshot);
  const hasLocalActivity = Object.values(activity).some((count) => count > 0);
  const status = useQuery({
    queryKey: ["connections", projectId],
    queryFn: () =>
      api<{ connections: Record<string, ConnectionStatus | null> }>(
        `/api/status/connections?projectId=${projectId}`,
      ),
    refetchInterval: hasLocalActivity ? 12000 : 30000,
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () =>
      api<{ tasks: { type: string; state: string }[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) =>
      busyKindsFromTasks(query.state.data?.tasks ?? []).size > 0 || hasLocalActivity ? 1500 : 15000,
  });
  // `activity` is an event signal: each change must trigger a task refresh.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activity intentionally triggers the effect without being read.
  useEffect(() => {
    queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
  }, [activity, projectId, queryClient]);
  const busyKinds = busyKindsFromTasks(tasks.data?.tasks ?? []);

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 px-2">
      {connectionEntries(locale, t).map(({ key, label }) => {
        const conn = status.data?.connections[key] ?? null;
        const busy = busyKinds.has(key) || isActivityBusy(key);
        const color =
          conn?.state === "connected"
            ? "bg-emerald-500"
            : conn?.state === "disconnected"
              ? "bg-red-500"
              : conn?.state === "unknown"
                ? "bg-amber-500"
                : "bg-zinc-700";
        const title = conn
          ? `${label}: ${conn.providerName} — ${
              conn.state === "connected"
                ? t.connected
                : conn.state === "disconnected"
                  ? t.disconnected
                  : "?"
            }`
          : `${label}: ${t.notConfigured}`;
        return (
          <span key={key} className="flex items-center gap-1" title={title}>
            <ConnectionDot busy={busy} color={color} />
            <span className="whitespace-nowrap text-[10px] text-zinc-500 truncate max-w-[100px]">
              {label}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/**
 * Bottom-left activity light. It spins while real backend work is in flight —
 * any task that is pending/running, or a generation request still mid-POST —
 * and settles to a static dot once everything finishes, fails, or is cancelled.
 * Driven by the shared task queue, so it reflects every generation surface.
 */
function ConnectionDot({ busy, color }: { busy: boolean; color: string }) {
  return busy ? (
    <span className="inline-block h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-2 border-emerald-500/30 border-t-emerald-400" />
  ) : (
    <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${color}`} />
  );
}
