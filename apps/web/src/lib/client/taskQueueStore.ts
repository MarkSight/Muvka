"use client";

import { api } from "@/lib/api";
import type { TaskState, TaskType } from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";

export const TASK_QUEUE_REFETCH_INTERVAL_MS = 30_000;
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

export type TaskQueueFilter = "all" | "succeeded" | "failed";

export interface TaskRow {
  id: string;
  projectId: string;
  type: TaskType;
  relatedObject: { kind: string; id: string } | null;
  model: string | null;
  description: string;
  state: TaskState;
  startTime: number | null;
  endTime: number | null;
  failureReason: string | null;
  retryCount: number;
  createdAt: number;
  /** Provider/task metadata used by result navigation (for example episode id). */
  payload?: Record<string, unknown>;
}

export interface TaskQueueSnapshot {
  snapshot: Map<string, TaskState>;
  tasks: TaskRow[];
  activeCount: number;
  byFilter: (filter: TaskQueueFilter) => TaskRow[];
  newlyTerminalSinceLastRender: TaskRow[];
}

export function tasksQueryKey(projectId: string): readonly ["tasks", string] {
  return ["tasks", projectId];
}

export function isTerminalTaskState(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.has(state);
}

export function deriveTaskQueue(
  tasks: readonly TaskRow[],
  previousSnapshot: ReadonlyMap<string, TaskState> | null,
): TaskQueueSnapshot {
  const taskList = [...tasks];
  const snapshot = new Map(taskList.map((task) => [task.id, task.state]));
  const newlyTerminalSinceLastRender =
    previousSnapshot === null
      ? []
      : taskList.filter(
          (task) => isTerminalTaskState(task.state) && previousSnapshot.get(task.id) !== task.state,
        );

  return {
    snapshot,
    tasks: taskList,
    activeCount: taskList.filter((task) => task.state === "pending" || task.state === "running")
      .length,
    byFilter: (filter) => {
      if (filter === "all") return taskList;
      return taskList.filter((task) => task.state === filter);
    },
    newlyTerminalSinceLastRender,
  };
}

/**
 * Shared project task query for the queue surfaces. Project change invalidation
 * already refreshes this key; the interval is only a low-frequency safety net.
 */
export function useTaskQueue(projectId: string) {
  const previous = useRef<{
    projectId: string;
    snapshot: Map<string, TaskState>;
  } | null>(null);
  const query = useQuery<{ tasks: TaskRow[] }>({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskRow[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: TASK_QUEUE_REFETCH_INTERVAL_MS,
  });
  const tasks = query.data?.tasks ?? [];
  const previousSnapshot =
    previous.current?.projectId === projectId ? previous.current.snapshot : null;
  const derived = deriveTaskQueue(tasks, query.data ? previousSnapshot : null);

  if (query.data) {
    previous.current = { projectId, snapshot: derived.snapshot };
  }

  return {
    tasks: derived.tasks,
    activeCount: derived.activeCount,
    byFilter: derived.byFilter,
    newlyTerminalSinceLastRender: derived.newlyTerminalSinceLastRender,
  };
}
