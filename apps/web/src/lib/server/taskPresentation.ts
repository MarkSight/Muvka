/**
 * 任务列表的展示投影：给没有 `model` 的任务行补上按项目与类型解析出的默认模型引用。
 *
 * 只读：不写库、不改传入的行，返回浅拷贝。解析不出模型（该类型不消费模型，或没有可用
 * provider）时保持 `null`，UI 显示为未选择模型。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { type ModelKind, modelKindForTask } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { defaultModelRefForKind } from "./defaultModels";

/**
 * 返回补好 `model` 的行；已有 `model` 的行原样返回（同一对象引用）。
 * 同一模型种类在一次调用里只解析一次（`fallbackByKind` 缓存），避免列表逐行查库。
 */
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
