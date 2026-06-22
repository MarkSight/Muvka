import { type MarkArtLandDb, tasks } from "@markartland/db";
import type { TaskCenter, TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { defaultModelRefForKind, modelKindForTaskType } from "./defaultModels";
import { resolveTextLlm } from "./llm";

function isUsableTaskModel(db: MarkArtLandDb, task: TaskRow): boolean {
  if (!task.model) return false;
  const kind = taskModelKind(task);
  if (kind !== "text") return true;
  try {
    resolveTextLlm(db, task.model);
    return true;
  } catch {
    return false;
  }
}

export function retryTaskWithCurrentModel(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  taskId: string,
): TaskRow | undefined {
  const task = taskCenter.get(taskId);
  if (task) {
    const kind = taskModelKind(task);
    const model =
      kind === "text" || !isUsableTaskModel(db, task)
        ? kind
          ? defaultModelRefForKind(db, task.projectId, kind)
          : null
        : null;
    if (model && model !== task.model) {
      db.update(tasks).set({ model }).where(eq(tasks.id, task.id)).run();
    }
  }
  return taskCenter.retry(taskId);
}

function taskModelKind(task: TaskRow) {
  if (task.type === "prompt_generation") {
    return task.relatedObject?.kind === "video_track" ? ("video" as const) : ("text" as const);
  }
  return modelKindForTaskType(task.type);
}
