/**
 * 任务耗时预估：用历史成功任务的真实耗时算 P50 / P90，供任务中心显示 ETA。
 *
 * 单位：所有时长都是毫秒，取自任务行同一时钟的 `endTime - startTime`。
 * 数据来源：只统计 `succeeded` 且起止时间齐全的任务，按 `endTime` 倒序取最近若干条。
 * 降级：项目内样本不足 `ETA_MIN_SAMPLES` 条时退到全库同类型样本；仍不足返回
 * `insufficient_data`，由调用方决定隐藏 ETA 而不是显示 0。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { tasks } from "@markartland/db";
import type { TaskType } from "@markartland/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";

/** 最少样本数（条）；取值是实现约定，低于它不给分位数，避免把一两单的噪声当 ETA。 */
export const ETA_MIN_SAMPLES = 3;
/** 统计窗口（条）：只看最近完成的这些任务；取值是实现约定，窗口越短越贴近当前 provider 速度。 */
export const ETA_HISTORY_WINDOW = 20;

/** 耗时分布估计；`source` 区分样本口径，`insufficient_data` 表示样本不够、不要当 0 用。 */
export type TaskDurationEstimate =
  /** `p50Ms` / `p90Ms` 为毫秒；`sampleSize` 是参与计算的实际条数（≤ 窗口上限）。 */
  | { source: "project" | "global"; sampleSize: number; p50Ms: number; p90Ms: number }
  | { source: "insufficient_data" };

/** 估算某项目某类型任务的耗时：项目内样本优先，不足退回全库同类型样本。只读。 */
export function estimateTaskDuration(
  db: MarkArtLandDb,
  projectId: string,
  type: TaskType,
): TaskDurationEstimate {
  const projectDurations = queryDurations(db, type, projectId);
  if (projectDurations.length >= ETA_MIN_SAMPLES) {
    return summarize("project", projectDurations);
  }

  const globalDurations = queryDurations(db, type);
  if (globalDurations.length < ETA_MIN_SAMPLES) {
    return { source: "insufficient_data" };
  }
  return summarize("global", globalDurations);
}

/**
 * 取同类型成功任务的耗时样本（毫秒），按结束时间倒序截取窗口。
 * 缺起止时间的历史行跳过；传 `projectId` 时只统计该项目。
 */
function queryDurations(db: MarkArtLandDb, type: TaskType, projectId?: string): number[] {
  const conditions = [
    eq(tasks.type, type),
    eq(tasks.state, "succeeded"),
    isNotNull(tasks.startTime),
    isNotNull(tasks.endTime),
  ];
  if (projectId !== undefined) conditions.push(eq(tasks.projectId, projectId));

  const rows = db
    .select({ startTime: tasks.startTime, endTime: tasks.endTime })
    .from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.endTime))
    .limit(ETA_HISTORY_WINDOW)
    .all();

  return rows.flatMap((row) => {
    if (row.startTime === null || row.endTime === null) return [];
    return [row.endTime - row.startTime];
  });
}

/** 升序排序后取分位数；先复制样本，不改调用方传入的数组。 */
function summarize(
  source: "project" | "global",
  durations: number[],
): Extract<TaskDurationEstimate, { source: "project" | "global" }> {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    source,
    sampleSize: sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p90Ms: percentile(sorted, 0.9),
  };
}

/**
 * 最近秩法取分位数：第 `ceil(n * quantile)` 个（从 1 数起），减 1 转成下标。
 * 样本非空时不会越界；空数组返回 0（调用方只会在样本够门槛时调到这里）。
 */
function percentile(sorted: number[], quantile: number): number {
  const index = Math.max(0, Math.ceil(sorted.length * quantile) - 1);
  return sorted[index] ?? 0;
}
