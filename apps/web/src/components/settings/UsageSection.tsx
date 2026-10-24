"use client";

/**
 * 设置 → 用量页签的 owner：项目级与全局级两块用量看板（计数卡、12 周点阵、按服务类别的明细表）。
 *
 * 数据来源：`GET /api/usage`；项目口径带 `projectId`，全局口径管理员带 `scope=system`、其他人拿到的
 * 只是自己的跨项目汇总。两个口径各自 30 秒轮询一次，设置页打开期间才跑。
 * 口径与单位（D-029）：token 是整数计数，`totalTokens` = prompt + completion + cache-write
 * （cache-read 已含在 prompt 里，不再重复相加）；`units` 按 `serviceKind` 计（image 张 / video 秒 /
 * tts 字符）；`costUsd` 单位 USD，是价目表估算值，查不到价目表时记 0 并单独累加 `unknownCosts`——
 * 展示按「未知」处理，不能当成 $0。日切按 UTC（服务端与点阵网格用同一算法）。
 * 边界：本组件只读看板，不发起记账；记账在 `lib/server/usage.ts`（只追加）。
 */

import { formatCost, formatTokens } from "@/components/agent/AgentConversation";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

interface Totals {
  /** 记账行数，不是「成功调用数」。 */
  requests: number;
  /** cache-read 命中过的行数（`cacheReadTokens > 0`）。 */
  cacheHits: number;
  /** 输入侧 token 数，已含 cache-read 部分。 */
  promptTokens: number;
  /** 输出侧 token 数。 */
  completionTokens: number;
  /** cache-read token 数，含在 `promptTokens` 里，只用于拆分展示。 */
  cacheReadTokens: number;
  /** cache-write token 数，是 `promptTokens` 之外额外的一部分。 */
  cacheWriteTokens: number;
  /** prompt + completion + cache-write；不含重复的 cache-read。 */
  totalTokens: number;
  /** 估算花费，单位 USD。 */
  costUsd: number;
  /** 价目表查不到、成本按未知记的行数（那些行的 `costUsd` 是 0）——显示成 UNKNOWN，不是 $0。 */
  unknownCosts: number;
}

interface Summary {
  totals: Totals;
  /** 按 UTC 日切的每日合计，`day` 是 `YYYY-MM-DD`（UTC）。 */
  daily: { day: string; requests: number; totalTokens: number; costUsd: number }[];
  /** 按服务类别聚合；`unit` 是服务端给的英文单位名（token/image/second/character），`units` 是该单位下的数量。 */
  byService: (Totals & { serviceKind: string; unit: string | null; units: number })[];
  /** 按 provider 与模型聚合，服务端按金额降序。 */
  byModel: (Totals & { serviceKind: string; providerId: string; model: string })[];
}

/**
 * 用量与计费看板：项目级与全局/系统级各一块，都带点阵日历、计数卡与按服务类别的明细：
 * 项目级只看这个项目，全局级对管理员是系统口径、对普通用户是自己的跨项目汇总。
 */
export function UsageSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  // D-005/D-016：全局口径的角色从共享身份 owner 取，不再用页面本地那支被收窄成 `{role}` 的 `["me"]` 查询。
  const me = useCurrentUser();
  const isAdmin = me.data?.user?.role === "admin";
  return (
    <div className="space-y-6">
      <h2 className="text-18 font-medium text-fg-heading">{t.usage}</h2>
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

/**
 * 一块看板：一个 URL 配一个缓存键。`queryKey` 由调用方给出，项目级与全局级必须不同，
 * 否则两块的数字会互相顶掉。数据没回来时只显示标题与省略号，不占用错误态。
 * 30 秒轮询是本页签的刷新节奏（记账不推送，只能靠轮询）。
 */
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
        <h3 className="text-14 font-medium text-fg-muted">{title}</h3>
        <p className="text-12 text-fg-subtle">…</p>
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
      <h3 className="text-14 font-medium text-fg-muted">{title}</h3>

      <div className="grid grid-cols-4 gap-2">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-xl border border-line bg-panel px-3 py-2">
            <p className="text-10 uppercase tracking-wide text-fg-subtle">{stat.label}</p>
            <p className="text-14 font-semibold tabular-nums text-fg-heading">{stat.value}</p>
          </div>
        ))}
      </div>

      <DotMatrix daily={summary.daily} />

      <ServiceTable summary={summary} />
    </section>
  );
}

/**
 * 12 周（84 天）点阵日历，色深按当日 token 量分四档。
 *
 * 日期键用 `toISOString().slice(0, 10)`（UTC），必须与服务端 `usageSummary` 的日切算法一致，
 * 否则整张网格会整体错位一天。接口取 90 天，网格只画最近 84 天。
 * 分档阈值是相对这 84 天最大值的比例（0.66 / 0.33），全零时 `max` 兜到 1 避免除零、并整片留空。
 */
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
    if (tokens === 0) return "bg-chip";
    const ratio = tokens / max;
    if (ratio > 0.66) return "bg-accent";
    if (ratio > 0.33) return "bg-accent/60";
    return "bg-accent/30";
  };

  return (
    <div className="rounded-xl border border-line bg-panel p-3">
      <p className="mb-2 text-10 uppercase tracking-wide text-fg-subtle">{t.usageHistory}</p>
      <div className="grid grid-flow-col grid-rows-7 gap-[3px]" style={{ width: "fit-content" }}>
        {grid.map((d) => (
          <span
            key={d.day}
            title={`${d.day} — ${t.requests}: ${d.requests}, ${t.tokens}: ${formatTokens(d.tokens)}, ${t.estCost}: ${formatCost(d.costUsd)}`}
            className={`h-[10px] w-[10px] rounded-mark ${level(d.tokens)}`}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * 按服务类别分组的明细表，每个类别一行，下面跟该类别的逐模型行。
 *
 * 类别顺序由这里的固定表决定（不沿用服务端按金额降序的排序）；不在表里的类别 `indexOf` 得 -1，
 * 会排到最前面，所以新增 `serviceKind` 时要同步这张表。
 */
function ServiceTable({ summary }: { summary: Summary }) {
  const { t } = useI18n();
  const serviceLabel = (kind: string) => (t as Record<string, string>)[`service_${kind}`] ?? kind;

  const order = ["text", "audio", "tts", "video", "image"];
  const services = [...summary.byService].sort(
    (a, b) => order.indexOf(a.serviceKind) - order.indexOf(b.serviceKind),
  );

  return (
    <div className="overflow-hidden rounded-xl border border-line">
      <table className="w-full text-left text-12">
        <thead className="bg-surface/60 text-fg-subtle">
          <tr>
            <th className="px-3 py-1.5 font-medium">{t.usageByModel}</th>
            <th className="px-3 py-1.5 font-medium">{t.requests}</th>
            <th className="px-3 py-1.5 font-medium">{t.inputTokens}</th>
            <th className="px-3 py-1.5 font-medium">{t.outputTokens}</th>
            <th className="px-3 py-1.5 font-medium">{t.cacheRead}</th>
            <th className="px-3 py-1.5 font-medium">{t.estCost}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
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
              <td colSpan={6} className="px-3 py-4 text-center text-fg-subtle">
                {t.empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** 一个服务类别的行加上它的逐模型行；`+N UNKNOWN` 只在该类别有查不到价目的行时出现。 */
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
        <td className="px-3 py-1.5 font-medium text-fg">
          {label}
          {service.units > 0 && (
            <span className="ml-1 text-10 text-fg-subtle">
              {service.units} {service.unit ?? ""}
            </span>
          )}
        </td>
        <td className="px-3 py-1.5 text-fg-muted">{service.requests}</td>
        <td className="px-3 py-1.5 text-fg-muted">{formatTokens(service.promptTokens)}</td>
        <td className="px-3 py-1.5 text-fg-muted">{formatTokens(service.completionTokens)}</td>
        <td className="px-3 py-1.5 text-fg-muted">{formatTokens(service.cacheReadTokens)}</td>
        <td className="px-3 py-1.5 text-fg-muted">
          {formatCost(service.costUsd)}
          {service.unknownCosts > 0 && (
            <span className="ml-1 text-10 text-status-warning-fg">
              +{service.unknownCosts} {commerceText(locale, "stateUnknown")}
            </span>
          )}
        </td>
      </tr>
      {models.map((m) => (
        <tr key={`${m.providerId}/${m.model}`}>
          <td className="px-3 py-1.5 pl-6 font-mono text-11 text-fg-subtle">
            {m.providerId} / {m.model}
          </td>
          <td className="px-3 py-1.5 text-fg-subtle">{m.requests}</td>
          <td className="px-3 py-1.5 text-fg-subtle">{formatTokens(m.promptTokens)}</td>
          <td className="px-3 py-1.5 text-fg-subtle">{formatTokens(m.completionTokens)}</td>
          <td className="px-3 py-1.5 text-fg-subtle">{formatTokens(m.cacheReadTokens)}</td>
          <td className="px-3 py-1.5 text-fg-subtle">{formatCost(m.costUsd)}</td>
        </tr>
      ))}
    </>
  );
}
