"use client";

import { AgentChatPanel } from "@/components/agent/AgentChatPanel";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { api } from "@/lib/api";
import { LOCALES } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { stageIcon } from "@/lib/scenarios/icons";
import { getScenario } from "@/lib/scenarios/registry";
import { useTheme } from "@/lib/theme/provider";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, Moon, Settings, Sun } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { useState } from "react";

interface ConnectionStatus {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

/**
 * Each stage's primary query, so hovering a nav item can warm it before the
 * click — the page then mounts with data already cached (no loading flash).
 * Keys/urls must match what the destination page's useQuery uses.
 */
const STAGE_PREFETCH: Record<string, (projectId: string) => { queryKey: unknown[]; url: string }> =
  {
    canvas: (p) => ({ queryKey: ["episodes", p], url: `/api/projects/${p}/episodes` }),
    production: (p) => ({ queryKey: ["episodes", p], url: `/api/projects/${p}/episodes` }),
    assets: (p) => ({ queryKey: ["assets", p], url: `/api/projects/${p}/assets` }),
    novel: (p) => ({ queryKey: ["chapters", p], url: `/api/projects/${p}/chapters` }),
    tasks: (p) => ({ queryKey: ["tasks", p], url: `/api/projects/${p}/tasks` }),
    agent: (p) => ({ queryKey: ["overview", p], url: `/api/projects/${p}/overview` }),
    skills: () => ({ queryKey: ["skills"], url: "/api/skills" }),
  };

export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const params = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const base = `/p/${params.projectId}`;

  // Warm the destination page's primary query on hover/focus. prefetchQuery
  // respects staleTime, so a fresh cache is left untouched.
  const prefetchStage = (stageId: string) => {
    const entry = STAGE_PREFETCH[stageId]?.(params.projectId);
    if (!entry) return;
    queryClient.prefetchQuery({ queryKey: entry.queryKey, queryFn: () => api(entry.url) });
  };

  // The project's scenario (projects.projectType) drives the workflow stages.
  // Defaults to comic_drama, which reproduces the original fixed nav.
  const project = useQuery({
    queryKey: ["project", params.projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${params.projectId}`),
  });
  const scenario = getScenario(project.data?.project.projectType);

  const nav = scenario.stages.map((stage) => ({
    id: stage.id,
    href: `${base}/${stage.id}`,
    label: t[stage.labelKey as keyof typeof t],
    icon: stageIcon(stage.icon),
  }));

  return (
    <div className="flex h-screen overflow-hidden">
      <aside className="flex h-screen w-52 shrink-0 flex-col overflow-y-auto border-r border-edge bg-panel p-3">
        <Link href="/" className="mb-4 flex items-center gap-2 px-2 text-white">
          <Home size={16} />
          <span className="font-semibold">{t.appName}</span>
        </Link>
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
              <span className="whitespace-nowrap">{label}</span>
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
          value={locale}
          onChange={(e) => setLocale(e.target.value as never)}
        >
          {LOCALES.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </select>

        <ConnectionDots projectId={params.projectId} />
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto p-6">{children}</main>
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
    </div>
  );
}

/** Small system connection indicators under the language setting. */
function ConnectionDots({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const status = useQuery({
    queryKey: ["connections"],
    queryFn: () =>
      api<{ connections: Record<string, ConnectionStatus | null> }>("/api/status/connections"),
    refetchInterval: 12000,
  });

  const entries: { key: string; label: string }[] = [
    { key: "text", label: "T" },
    { key: "image", label: "I" },
    { key: "video", label: "V" },
    { key: "tts", label: "S" },
  ];

  return (
    <div className="mt-2 flex items-center gap-2 px-2">
      <ActivityIndicator projectId={projectId} />
      {entries.map(({ key, label }) => {
        const conn = status.data?.connections[key] ?? null;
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
            <span className={`h-2 w-2 rounded-full ${color}`} />
            <span className="text-[10px] text-zinc-500">{label}</span>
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
function ActivityIndicator({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const mutating = useIsMutating();
  const tasks = useQuery({
    queryKey: ["active-tasks", projectId],
    queryFn: () => api<{ tasks: { state: string }[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => {
      const rows = query.state.data?.tasks ?? [];
      const active = rows.some((task) => task.state === "pending" || task.state === "running");
      // Poll briskly while work runs; back off when the queue is quiet.
      return active ? 1500 : 5000;
    },
  });
  const activeCount = (tasks.data?.tasks ?? []).filter(
    (task) => task.state === "pending" || task.state === "running",
  ).length;
  const busy = activeCount > 0 || mutating > 0;

  return busy ? (
    <span
      title={activeCount > 0 ? `${t.generating} (${activeCount})` : t.generating}
      className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-emerald-500/30 border-t-emerald-400"
    />
  ) : (
    <span
      title={t.state_idle}
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500/40"
    />
  );
}
