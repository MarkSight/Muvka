import type { MarkArtLandDb } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { defaultModelRefForTaskType } from "./defaultModels";

export function withDisplayTaskModels(
  db: MarkArtLandDb,
  projectId: string,
  rows: TaskRow[],
): TaskRow[] {
  const fallbackByType = new Map<string, string | null>();
  return rows.map((task) => {
    if (task.model) return task;
    if (!fallbackByType.has(task.type)) {
      fallbackByType.set(task.type, defaultModelRefForTaskType(db, projectId, task.type));
    }
    return { ...task, model: fallbackByType.get(task.type) ?? null };
  });
}
