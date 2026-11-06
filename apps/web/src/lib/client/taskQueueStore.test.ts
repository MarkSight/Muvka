import { describe, expect, it } from "vitest";
import {
  TASK_QUEUE_REFETCH_INTERVAL_MS,
  deriveTaskQueue,
  taskQueueRefetchOptions,
  tasksQueryKey,
} from "./taskQueueStore";
import type { TaskRow } from "./taskQueueStore";

function task(id: string, state: TaskRow["state"], endTime: number | null = null): TaskRow {
  return {
    id,
    projectId: "project-1",
    type: "video_generation",
    relatedObject: null,
    model: null,
    description: id,
    state,
    startTime: null,
    endTime,
    failureReason: null,
    retryCount: 0,
    createdAt: 1,
  };
}

describe("task queue store logic", () => {
  it("keeps the shared query key and low-frequency safety interval", () => {
    expect(tasksQueryKey("project-1")).toEqual(["tasks", "project-1"]);
    // 无项目场景的停车位 key（`ConnectionStatusLight` 禁用查询时挂在这个键上）。
    expect(tasksQueryKey(null)).toEqual(["tasks", null]);
    expect(TASK_QUEUE_REFETCH_INTERVAL_MS).toBe(30_000);
  });

  it("counts active work and exposes the all, succeeded, and failed filters", () => {
    const result = deriveTaskQueue(
      [
        task("pending", "pending"),
        task("running", "running"),
        task("ok", "succeeded", 2),
        task("bad", "failed", 3),
        task("cancelled", "cancelled", 4),
      ],
      null,
    );

    expect(result.activeCount).toBe(2);
    expect(result.byFilter("all").map((row) => row.id)).toEqual([
      "pending",
      "running",
      "ok",
      "bad",
      "cancelled",
    ]);
    expect(result.byFilter("succeeded").map((row) => row.id)).toEqual(["ok"]);
    expect(result.byFilter("failed").map((row) => row.id)).toEqual(["bad"]);
  });

  it("does not report terminal rows on the first snapshot, then reports transitions only", () => {
    const initial = deriveTaskQueue([task("ok", "succeeded", 2), task("waiting", "pending")], null);
    const next = deriveTaskQueue(
      [task("ok", "succeeded", 2), task("waiting", "failed", 5)],
      initial.snapshot,
    );

    expect(initial.newlyTerminalSinceLastRender).toEqual([]);
    expect(next.newlyTerminalSinceLastRender.map((row) => row.id)).toEqual(["waiting"]);
  });

  it("polls in the background only when the caller asks for it", () => {
    expect(taskQueueRefetchOptions(false)).toEqual({
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
    });
    expect(taskQueueRefetchOptions(true)).toEqual({
      refetchInterval: 30_000,
      refetchIntervalInBackground: true,
    });
  });
});
