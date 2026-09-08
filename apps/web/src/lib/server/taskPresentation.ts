import type { MarkArtLandDb } from "@markartland/db";
import { type ModelKind, modelKindForTask } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { defaultModelRefForKind } from "./defaultModels";

export function withDisplayTaskModels(
  db: MarkArtLandDb,
  projectId: string,
  rows: TaskRow[],
): TaskRow[] {
  const fallbackByKind = new Map<ModelKind, string | null>();
  return rows.map((task) => {
    if (task.model) return task;
    const kind = modelKindForTask({
      type: task.type,
      relatedObjectKind: task.relatedObject?.kind,
    });
    if (!kind) return task;
    if (!fallbackByKind.has(kind)) {
      fallbackByKind.set(kind, defaultModelRefForKind(db, projectId, kind));
    }
    return { ...task, model: fallbackByKind.get(kind) ?? null };
  });
}
