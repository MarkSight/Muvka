"use client";

import { formatCost, formatTokens } from "@/components/agent/AgentChatPanel";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

interface Totals {
  requests: number;
  cacheHits: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Rows whose USD cost is not estimable — shown as UNKNOWN, never $0. */
  unknownCosts: number;
}

interface Summary {
  totals: Totals;
  daily: { day: string; requests: number; totalTokens: number; costUsd: number }[];
  byService: (Totals & { serviceKind: string; unit: string | null; units: number })[];
  byModel: (Totals & { serviceKind: string; providerId: string; model: string })[];
}

/**
 * Usage & billing dashboards: project-level and global/system-level, each
 * with a dot-matrix daily activity grid, headline counters, and API-level
 * detail grouped by service type.
 */
export function UsageSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  // D-005/D-016: role for the global-scope tab comes from the identity owner,
  // never from a page-local `["me"]` query with a narrowed `{role}` DTO.
  const me = useCurrentUser();
  const isAdmin = me.data?.user?.role === "admin";
  return (
    <div className="space-y-6">
      <h2 className="text-base font-semibold text-white">{t.usage}</h2>
      <UsageScope
        title={t.usageProject}
        url={`/api/usage?projectId=${projectId}&days=90`}
        queryKey={["usage", projectId]}
      />
      <UsageScope
        title={t.usageGlobal}
        url={isAdmin ? "/api/usage?scope=system&days=90" : "/api/usage?days=90"}
        queryKey={["usage", isAdmin ? "system" : "own"]}
      />
    </div>
  );
}

function UsageScope({
  title,
  url,
  queryKey,
}: {
  title: string;
  url: string;
  queryKey: (string | undefined)[];
}) {
  const { t, locale } = useI18n();
  const query = useQuery({
    queryKey,
    queryFn: () => api<{ summary: Summary }>(url),
    refetchInterval: 30000,
  });
  const summary = query.data?.summary;
  if (!summary)
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-medium text-zinc-300">{title}</h3>
        <p className="text-xs text-zinc-600">…</p>
      </section>
    );

  const { totals } = summary;
  const stats = [
    { label: t.requests, value: String(totals.requests) },
    { label: t.cacheHits, value: String(totals.cacheHits) },
    { label: t.tokens, value: formatTokens(totals.totalTokens) },
    { label: t.estCost, value: formatCost(totals.costUsd) },
    ...(totals.unknownCosts > 0
      ? [{ label: commerceText(locale, "stateUnknown"), value: String(totals.unknownCosts) }]
      : []),
  ];

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium text-zinc-300">{title}</h3>

      <div className="grid grid-cols-4 gap-2">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-md border border-edge bg-surface/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wide text-zinc-500">{stat.label}</p>
            <p className="text-sm font-semibold text-white">{stat.value}</p>
          </div>
        ))}
      </div>

      <DotMatrix daily={summary.daily} />

      <ServiceTable summary={summary} />
    </section>
  );
}

/** GitHub-style 12-week dot matrix; intensity follows daily token volume. */
function DotMatrix({ daily }: { daily: Summary["daily"] }) {
  const { t } = useI18n();
  const weeks = 12;
  const grid = useMemo(() => {
    const byDay = new Map(daily.map((d) => [d.day, d]));
    const today = new Date();
    const days: { day: string; tokens: number; costUsd: number; requests: number }[] = [];
    for (let i = weeks * 7 - 1; i >= 0; i--) {
      const date = new Date(today.getTime() - i * 86_400_000);
      const key = date.toISOString().slice(0, 10);
      const row = byDay.get(key);
      days.push({
        day: key,
        tokens: row?.totalTokens ?? 0,
        costUsd: row?.costUsd ?? 0,
        requests: row?.requests ?? 0,
      });
    }
    return days;
  }, [daily]);

  const max = Math.max(1, ...grid.map((d) => d.tokens));
  const level = (tokens: number) => {
    if (tokens === 0) return "bg-zinc-800";
    const ratio = tokens / max;
    if (ratio > 0.66) return "bg-accent";
    if (ratio > 0.33) return "bg-accent/60";
    return "bg-accent/30";
  };

  return (
    <div className="rounded-md border border-edge bg-surface/40 p-3">
      <p className="mb-2 text-[10px] uppercase tracking-wide text-zinc-500">{t.usageHistory}</p>
      <div className="grid grid-flow-col grid-rows-7 gap-[3px]" style={{ width: "fit-content" }}>
        {grid.map((d) => (
          <span
            key={d.day}
            title={`${d.day} — ${t.requests}: ${d.requests}, ${t.tokens}: ${formatTokens(d.tokens)}, ${t.estCost}: ${formatCost(d.costUsd)}`}
            className={`h-[10px] w-[10px] rounded-[2px] ${level(d.tokens)}`}
          />
        ))}
      </div>
    </div>
  );
}

function ServiceTable({ summary }: { summary: Summary }) {
  const { t } = useI18n();
  const serviceLabel = (kind: string) => (t as Record<string, string>)[`service_${kind}`] ?? kind;

  const order = ["text", "audio", "tts", "video", "image"];
  const services = [...summary.byService].sort(
    (a, b) => order.indexOf(a.serviceKind) - order.indexOf(b.serviceKind),
  );

  return (
    <div className="overflow-hidden rounded-md border border-edge">
      <table className="w-full text-left text-xs">
        <thead className="bg-surface/60 text-zinc-500">
          <tr>
            <th className="px-3 py-1.5 font-medium">{t.usageByModel}</th>
            <th className="px-3 py-1.5 font-medium">{t.requests}</th>
            <th className="px-3 py-1.5 font-medium">{t.inputTokens}</th>
            <th className="px-3 py-1.5 font-medium">{t.outputTokens}</th>
            <th className="px-3 py-1.5 font-medium">{t.cacheRead}</th>
            <th className="px-3 py-1.5 font-medium">{t.estCost}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-edge">
          {services.map((service) => (
            <ServiceRows
              key={service.serviceKind}
              label={serviceLabel(service.serviceKind)}
              service={service}
              models={summary.byModel.filter((m) => m.serviceKind === service.serviceKind)}
            />
          ))}
          {services.length === 0 && (
            <tr>
              <td colSpan={6} className="px-3 py-4 text-center text-zinc-600">
                {t.empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function ServiceRows({
  label,
  service,
  models,
}: {
  label: string;
  service: Totals & { serviceKind: string; unit: string | null; units: number };
  models: (Totals & { providerId: string; model: string })[];
}) {
  const { locale } = useI18n();
  return (
    <>
      <tr className="bg-surface/30">
        <td className="px-3 py-1.5 font-medium text-zinc-200">
          {label}
          {service.units > 0 && (
            <span className="ml-1 text-[10px] text-zinc-500">
              {service.units} {service.unit ?? ""}
            </span>
          )}
        </td>
        <td className="px-3 py-1.5 text-zinc-400">{service.requests}</td>
        <td className="px-3 py-1.5 text-zinc-400">{formatTokens(service.promptTokens)}</td>
        <td className="px-3 py-1.5 text-zinc-400">{formatTokens(service.completionTokens)}</td>
        <td className="px-3 py-1.5 text-zinc-400">{formatTokens(service.cacheReadTokens)}</td>
        <td className="px-3 py-1.5 text-zinc-300">
          {formatCost(service.costUsd)}
          {service.unknownCosts > 0 && (
            <span className="ml-1 text-[10px] text-amber-400">
              +{service.unknownCosts} {commerceText(locale, "stateUnknown")}
            </span>
          )}
        </td>
      </tr>
      {models.map((m) => (
        <tr key={`${m.providerId}/${m.model}`}>
          <td className="px-3 py-1.5 pl-6 font-mono text-[11px] text-zinc-500">
            {m.providerId} / {m.model}
          </td>
          <td className="px-3 py-1.5 text-zinc-500">{m.requests}</td>
          <td className="px-3 py-1.5 text-zinc-500">{formatTokens(m.promptTokens)}</td>
          <td className="px-3 py-1.5 text-zinc-500">{formatTokens(m.completionTokens)}</td>
          <td className="px-3 py-1.5 text-zinc-500">{formatTokens(m.cacheReadTokens)}</td>
          <td className="px-3 py-1.5 text-zinc-500">{formatCost(m.costUsd)}</td>
        </tr>
      ))}
    </>
  );
}
