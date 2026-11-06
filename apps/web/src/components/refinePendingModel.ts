/**
 * 进行中精修占位的投影（D-716）：从任务查询里筛出作用于本目标的活动精修 / 宫格切分任务。
 *
 * 数据通道：`['tasks', projectId]` 的任务行 → 本纯函数 → 候选条首部的占位格。占位只是任务的投影，
 * 任务终态后不再命中，随候选列表失效刷新自然消失；失败详情归任务中心，这里不展示。
 */
import { type TaskLike, isActiveTask } from "@/lib/client/taskButtons";

/** 一个占位格：状态按五态里的 `queued` / `running` 呈现。 */
export interface PendingRefinement {
  taskId: string;
  type: "image_refinement" | "image_grid_split";
  state: "queued" | "running";
}

const REFINE_TASK_TYPES = new Set(["image_refinement", "image_grid_split"]);

/** 活动精修任务，创建时间最新的在前；`pending` 对用户呈现为 `queued`。 */
export function selectPendingRefinements(
  tasks: readonly TaskLike[] | undefined,
  target: { kind: string; id: string },
): PendingRefinement[] {
  return (tasks ?? [])
    .filter(
      (task) =>
        REFINE_TASK_TYPES.has(task.type) &&
        isActiveTask(task) &&
        task.relatedObject?.kind === target.kind &&
        task.relatedObject.id === target.id,
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .map((task) => ({
      taskId: task.id ?? "",
      type: task.type as PendingRefinement["type"],
      state: task.state === "running" ? "running" : "queued",
    }));
}
