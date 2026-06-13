"use client";

import { AgentChatPanel } from "@/components/agent/AgentChatPanel";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { api } from "@/lib/api";
import { LOCALES } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Bot,
  Boxes,
  Clapperboard,
  Home,
  ListChecks,
  ScrollText,
  Settings,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { useState } from "react";

interface ConnectionStatus {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
  const params = useParams<{ projectId: string }>();
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const base = `/p/${params.projectId}`;

  // Workflow sections are project-bound; Agent / Skills / Assets are global,
  // independent sections.
  const nav = [
    { href: `${base}/novel`, label: t.novel, icon: BookOpen },
    { href: `${base}/script`, label: t.script, icon: ScrollText },
    { href: `${base}/production`, label: t.production, icon: Clapperboard },
    { href: `${base}/tasks`, label: t.tasks, icon: ListChecks },
    { href: `${base}/agent`, label: t.agent, icon: Bot },
    { href: `${base}/skills`, label: t.skills, icon: Sparkles },
    { href: `${base}/assets`, label: t.assets, icon: Boxes },
  ];

  return (
    <div className="flex h-screen overflow-hidden">
      <aside className="flex h-screen w-52 shrink-0 flex-col overflow-y-auto border-r border-edge bg-panel p-3">
        <Link href="/" className="mb-4 flex items-center gap-2 px-2 text-white">
          <Home size={16} />
          <span className="font-semibold">{t.appName}</span>
        </Link>
        <nav className="flex-1 space-y-1">
          {nav.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-sm ${
                pathname.startsWith(href)
                  ? "bg-accent/20 text-white"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Icon size={15} />
              {label}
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

        <ConnectionDots />
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto p-6">{children}</main>
      {["novel", "script", "production"].some((s) => pathname.startsWith(`${base}/${s}`)) && (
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
function ConnectionDots() {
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
