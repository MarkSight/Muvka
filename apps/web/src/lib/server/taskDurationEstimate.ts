import type { MarkArtLandDb } from "@markartland/db";
import { tasks } from "@markartland/db";
import type { TaskType } from "@markartland/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";

export const ETA_MIN_SAMPLES = 3;
export const ETA_HISTORY_WINDOW = 20;

export type TaskDurationEstimate =
  | { source: "project" | "global"; sampleSize: number; p50Ms: number; p90Ms: number }
  | { source: "insufficient_data" };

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

function percentile(sorted: number[], quantile: number): number {
  const index = Math.max(0, Math.ceil(sorted.length * quantile) - 1);
  return sorted[index] ?? 0;
}
