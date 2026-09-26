/**
 * 统一用量记账：智能体对话、任务 worker、图片/视频/TTS 作业的每次可计费调用都落一行 `usage_records`，
 * 项目级与全局看板因此读同一个事实来源。
 *
 * 单位与口径：token 字段是整数计数，`promptTokens` 已含 cache-read（不再重复相加），
 * `cacheWriteTokens` 是额外部分；`units` 按 `serviceKind` 计（image 张、video 秒、tts 字符）；
 * `costUsd` 单位 USD，由 `@markartland/providers` 的价目表估算，查不到价目表时 `costSource` 记
 * `unknown`、`costUsd` 记 0——展示层必须按「未知」而不是「$0」处理，`unknownCosts` 就是给它的计数。
 * 边界：正常路径只追加，不改不删；项目被彻底清除时该项目的用量行随项目一起删（见 `projectDeletion.ts`），
 * `projectId` 为 null 的行不受影响。`createdAt` 单位 ms。
 * @see docs/designs/2026-09-11-api-billing-roles.md
 */

import { type MarkArtLandDb, projects, usageRecords } from "@markartland/db";
import { estimateTextCost, estimateUnitCost } from "@markartland/providers";
import { newId, now } from "@markartland/shared";
import { and, eq, gte, inArray } from "drizzle-orm";

/**
 * 一次文本调用要记账的输入。
 *
 * 不在这里的字段：金额与 `costSource` 由价目表估算后填；`cacheHit` 由 cache-read 是否大于 0 推出。
 */
export interface TextUsageInput {
  /** 归属项目；null 表示私域/系统级调用，不计入项目口径。 */
  projectId?: string | null;
  /** 触发调用的来源：agent_chat | task:<type> | … */
  source: string;
  providerId: string;
  model: string;
  /** 用途备注；缺省写空串。 */
  purpose?: string;
  /** 单次输出上限，单位 token；缺省 0 表示未限制。 */
  maxOutputTokens?: number;
  /** 本次调用超时，单位 ms；缺省 0。 */
  timeoutMs?: number;
  /** provider 返回的结束原因；null = 没有值。 */
  finishReason?: string | null;
  /** 失败时的错误 code；null = 成功或未知。 */
  errorCode?: string | null;
  /** token 计数口径见 `@markartland/providers` 的 `TextUsage`。 */
  usage: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

/**
 * 记一条文本调用：token 与 USD 成本交给 `estimateTextCost`，价目表没有该模型时写
 * `costSource: "unknown"` 与 `costUsd: 0`（未知不是免费）。`units` 固定 0——文本按 token 计。
 * 所有计数先四舍五入成整数再落库。
 */
export function recordTextUsage(db: MarkArtLandDb, input: TextUsageInput): void {
  const { costUsd, costSource } = estimateTextCost(input.model, input.usage);
  const cacheRead = input.usage.cacheReadTokens ?? 0;
  db.insert(usageRecords)
    .values({
      id: newId("usg"),
      projectId: input.projectId ?? null,
      source: input.source,
      serviceKind: "text",
      providerId: input.providerId,
      model: input.model,
      purpose: input.purpose ?? "",
      maxOutputTokens: Math.round(input.maxOutputTokens ?? 0),
      timeoutMs: Math.round(input.timeoutMs ?? 0),
      finishReason: input.finishReason ?? null,
      errorCode: input.errorCode ?? null,
      promptTokens: Math.round(input.usage.promptTokens || 0),
      completionTokens: Math.round(input.usage.completionTokens || 0),
      cacheReadTokens: Math.round(cacheRead),
      cacheWriteTokens: Math.round(input.usage.cacheWriteTokens ?? 0),
      cacheHit: cacheRead > 0,
      units: 0,
      costUsd: costUsd ?? 0,
      costSource,
      createdAt: now(),
    })
    .run();
}

/**
 * 记一条按单位计费的调用（图片/视频/TTS）：成本交给 `estimateUnitCost`，查不到价目表时同样是
 * `unknown` + 0。`units` 单位由 `serviceKind` 决定（张/秒/字符），token 列固定 0。
 */
export function recordUnitUsage(
  db: MarkArtLandDb,
  input: {
    projectId?: string | null;
    source: string;
    serviceKind: "image" | "video" | "tts";
    providerId: string;
    model: string;
    units: number;
  },
): void {
  const { costUsd, costSource } = estimateUnitCost(input.serviceKind, input.model, input.units);
  db.insert(usageRecords)
    .values({
      id: newId("usg"),
      projectId: input.projectId ?? null,
      source: input.source,
      serviceKind: input.serviceKind,
      providerId: input.providerId,
      model: input.model,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHit: false,
      units: input.units,
      costUsd: costUsd ?? 0,
      costSource,
      createdAt: now(),
    })
    .run();
}

/** 一组用量合计；token 是整数计数，`costUsd` 单位 USD。 */
export interface UsageTotals {
  /** 行数，一行代表一次调用。 */
  requests: number;
  cacheHits: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** prompt + completion + cacheWrite；prompt 已含 cacheRead，不重复相加。 */
  totalTokens: number;
  /** 估算金额合计（USD）；未估出的行按 0 计入，另见 `unknownCosts`。 */
  costUsd: number;
  /** 未估出成本的行数——必须展示为 UNKNOWN，不能当成确定的 $0（D-007）。 */
  unknownCosts: number;
}

/** 看板用的聚合结果。 */
export interface UsageSummary {
  totals: UsageTotals;
  /** 每个 UTC 日一个桶，旧到新；`day` 是 `YYYY-MM-DD`，喂点阵图。 */
  daily: { day: string; requests: number; totalTokens: number; costUsd: number }[];
  /** 每个服务一个桶；`unit` 是该服务的展示单位，`units` 是各服务自己单位的合计。 */
  byService: (UsageTotals & { serviceKind: string; unit: string | null; units: number })[];
  /** 每个 `serviceKind/providerId/model` 一个桶。 */
  byModel: (UsageTotals & { serviceKind: string; providerId: string; model: string })[];
}

/** 一天的毫秒数；按 UTC 日切桶与 `days` 换算都用它。 */
const DAY_MS = 86_400_000;

/** 每个服务模态的展示单位，与 `commerce.ts` 的 `SERVICE_UNITS` 同口径（D-007 统一费率标尺）。 */
const SERVICE_DISPLAY_UNITS: Record<string, string> = {
  text: "token",
  image: "image",
  video: "second",
  tts: "character",
};

/** 全零的合计骨架，避免各处漏初始化字段。 */
function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    cacheHits: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unknownCosts: 0,
  };
}

/**
 * 把一行累加进合计：`requests` 每行加一，`totalTokens` 按 prompt + completion + cacheWrite 累加，
 * `unknownCosts` 只对 `costSource === "unknown"` 的行加一。
 */
function accumulate(t: UsageTotals, row: typeof usageRecords.$inferSelect): void {
  t.requests += 1;
  t.cacheHits += row.cacheHit ? 1 : 0;
  t.promptTokens += row.promptTokens;
  t.completionTokens += row.completionTokens;
  t.cacheReadTokens += row.cacheReadTokens;
  t.cacheWriteTokens += row.cacheWriteTokens;
  t.totalTokens += row.promptTokens + row.completionTokens + row.cacheWriteTokens;
  t.costUsd += row.costUsd;
  if (row.costSource === "unknown") t.unknownCosts += 1;
}

/**
 * 聚合用量行；作用域三选一：
 * - `projectId`：单个项目（归属由调用方校验，如 `requireProject`）；
 * - `ownerId`：该用户名下所有未删除项目（`deletedAt = 0`），项目删除后不再计入；
 * - 都不传：全局，仅管理员路由这样调用（调用方自己保证权限）。
 *
 * `days` 默认 90，起点是 `now() - days * DAY_MS`；usage 路由会把参数夹在 1..365。
 * `daily` 按 UTC 日切桶并升序，`byService`/`byModel` 按成本倒序。
 */
export function usageSummary(
  db: MarkArtLandDb,
  opts: { projectId?: string; ownerId?: string; days?: number } = {},
): UsageSummary {
  const days = opts.days ?? 90;
  const since = now() - days * DAY_MS;
  let ownedProjectIds: string[] | null = null;
  if (opts.ownerId) {
    ownedProjectIds = db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.userId, opts.ownerId), eq(projects.deletedAt, 0)))
      .all()
      .map((row) => row.id);
  }
  const scopeFilters = [
    gte(usageRecords.createdAt, since),
    ...(opts.projectId ? [eq(usageRecords.projectId, opts.projectId)] : []),
    ...(ownedProjectIds ? [inArray(usageRecords.projectId, ownedProjectIds)] : []),
  ];
  const rows = db
    .select()
    .from(usageRecords)
    .where(and(...scopeFilters))
    .all();

  const totals = emptyTotals();
  const daily = new Map<
    string,
    { day: string; requests: number; totalTokens: number; costUsd: number }
  >();
  const byService = new Map<
    string,
    UsageTotals & { serviceKind: string; unit: string | null; units: number }
  >();
  const byModel = new Map<
    string,
    UsageTotals & { serviceKind: string; providerId: string; model: string }
  >();

  for (const row of rows) {
    accumulate(totals, row);

    const day = new Date(Math.floor(row.createdAt / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
    const d = daily.get(day) ?? { day, requests: 0, totalTokens: 0, costUsd: 0 };
    d.requests += 1;
    d.totalTokens += row.promptTokens + row.completionTokens + row.cacheWriteTokens;
    d.costUsd += row.costUsd;
    daily.set(day, d);

    const s =
      byService.get(row.serviceKind) ??
      Object.assign(emptyTotals(), {
        serviceKind: row.serviceKind,
        unit: SERVICE_DISPLAY_UNITS[row.serviceKind] ?? null,
        units: 0,
      });
    accumulate(s, row);
    s.units += row.units;
    byService.set(row.serviceKind, s);

    const modelKey = `${row.serviceKind}/${row.providerId}/${row.model}`;
    const m =
      byModel.get(modelKey) ??
      Object.assign(emptyTotals(), {
        serviceKind: row.serviceKind,
        providerId: row.providerId,
        model: row.model,
      });
    accumulate(m, row);
    byModel.set(modelKey, m);
  }

  return {
    totals,
    daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
    byService: [...byService.values()].sort((a, b) => b.costUsd - a.costUsd),
    byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd),
  };
}
