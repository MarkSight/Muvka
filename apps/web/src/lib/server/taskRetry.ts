/**
 * 任务中心的重试入口：单任务与批量重试，重排前把失效的模型引用换回当前默认模型。
 *
 * 数据通道：任务中心页面（`GET/POST /api/projects/[projectId]/tasks`）→ `retryFailedBatch` →
 * `TaskCenter.retry`，后者把行改回 `pending` 并递增 `retryCount`。
 * 边界：只重排任务行；能否成功由 worker 决定，本模块不做生成。
 * 不变量：只重试 `failed` 且属于该项目的任务；其他情况跳过并回报原因，不抛错。
 */
import { type MarkArtLandDb, tasks } from "@markartland/db";
import { modelKindForTask } from "@markartland/shared";
import type { TaskCenter, TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { defaultModelRefForKind } from "./defaultModels";
import { resolveTextLlm } from "./llm";

/**
 * 任务当前的模型引用现在还能用吗？
 * 没有 `model` 直接算不可用；文本类要真正解析一次 provider（解析失败＝已失效）；
 * 非文本类不做解析——这里不判断视频/图片模型名是否还能用。
 */
function isUsableTaskModel(db: MarkArtLandDb, task: TaskRow): boolean {
  if (!task.model) return false;
  const kind = taskModelKind(task);
  if (kind !== "text") return true;
  try {
    resolveTextLlm(db, task.projectId, task.model);
    return true;
  } catch {
    return false;
  }
}

/**
 * 重试前校正模型，然后交给任务中心重排。
 *
 * 换模型的规则：文本任务一律改用当前默认文本模型（旧引用可能已失效或指向撤下的模型）；
 * 非文本任务只在缺 `model` 时补当前默认，已有引用不动。模型确实变化时直接改任务行的
 * `model` 列——这一步不发任务变更事件，紧随其后的 `retry` 会通知。
 * 任务不存在或不是 `failed` 时 `retry` 原样返回，不会重排。
 */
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

/**
 * 批量重试失败任务：逐个校验项目归属与 `failed` 状态，跳过找不到、不属于本项目、
 * 或重排时已不是失败态的任务，并给出 `not_found` / `not_failed_at_retry_time` 原因。
 * 非事务：循环中途出错时已重排的任务保持重排，不回收。
 */
export function retryFailedBatch(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  taskIds: string[],
  projectId: string,
): {
  retried: TaskRow[];
  skipped: { id: string; reason: "not_found" | "not_failed_at_retry_time" }[];
} {
  const retried: TaskRow[] = [];
  const skipped: { id: string; reason: "not_found" | "not_failed_at_retry_time" }[] = [];

  for (const id of taskIds) {
    const task = taskCenter.get(id);
    if (!task || task.projectId !== projectId) {
      skipped.push({ id, reason: "not_found" });
      continue;
    }
    if (task.state !== "failed") {
      skipped.push({ id, reason: "not_failed_at_retry_time" });
      continue;
    }

    const updated = retryTaskWithCurrentModel(db, taskCenter, id);
    if (updated?.state === "pending") {
      retried.push(updated);
    } else {
      skipped.push({ id, reason: "not_failed_at_retry_time" });
    }
  }

  return { retried, skipped };
}

/**
 * Remove a batch of settled task rows from the queue history. `remove` already
 * refuses pending/running rows and rows owned by another project, so a task that
 * moved on between selection and this call is skipped instead of deleted.
 */
export function deleteTaskBatch(
  taskCenter: TaskCenter,
  taskIds: string[],
  projectId: string,
): {
  deleted: string[];
  skipped: { id: string; reason: "not_found" | "not_deletable_at_delete_time" }[];
} {
  const deleted: string[] = [];
  const skipped: { id: string; reason: "not_found" | "not_deletable_at_delete_time" }[] = [];

  for (const id of taskIds) {
    const task = taskCenter.get(id);
    if (!task || task.projectId !== projectId) {
      skipped.push({ id, reason: "not_found" });
      continue;
    }
    if (taskCenter.remove(id, projectId)) {
      deleted.push(id);
    } else {
      skipped.push({ id, reason: "not_deletable_at_delete_time" });
    }
  }

  return { deleted, skipped };
}

/** 任务对应的模型种类；`null` 表示该任务类型不消费模型（如 export）。 */
function taskModelKind(task: TaskRow) {
  return modelKindForTask({
    type: task.type,
    relatedObjectKind: task.relatedObject?.kind,
  });
}
