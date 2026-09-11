import { type MarkArtLandDb, projects, usageRecords } from "@markartland/db";
import { estimateTextCost, estimateUnitCost } from "@markartland/providers";
import { newId, now } from "@markartland/shared";
import { and, eq, gte, inArray } from "drizzle-orm";

/**
 * Unified usage accounting. Every billable call — agent chat turns, task
 * workers, image/video/TTS jobs — lands here as one row, so project-level and
 * global dashboards read from a single source of truth.
 */

export interface TextUsageInput {
  projectId?: string | null;
  /** what triggered the call: agent_chat | task:<type> | … */
  source: string;
  providerId: string;
  model: string;
  purpose?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  finishReason?: string | null;
  errorCode?: string | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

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

export interface UsageTotals {
  requests: number;
  cacheHits: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Rows whose USD cost could not be estimated — must surface as UNKNOWN,
   * never as a determined $0 (D-007). */
  unknownCosts: number;
}

export interface UsageSummary {
  totals: UsageTotals;
  /** one bucket per UTC day, oldest first — feeds the dot-matrix viz */
  daily: { day: string; requests: number; totalTokens: number; costUsd: number }[];
  byService: (UsageTotals & { serviceKind: string; unit: string | null; units: number })[];
  byModel: (UsageTotals & { serviceKind: string; providerId: string; model: string })[];
}

const DAY_MS = 86_400_000;

/** Platform display unit per service modality (D-007 unified rate scale). */
const SERVICE_DISPLAY_UNITS: Record<string, string> = {
  text: "token",
  image: "image",
  video: "second",
  tts: "character",
};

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
 * Aggregate usage rows. Scope is exactly one of:
 * - `projectId` — one specific project (owner verified by the caller);
 * - `ownerId` — every project owned by that user;
 * - neither — global/system-wide (admin-only, caller enforces).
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
