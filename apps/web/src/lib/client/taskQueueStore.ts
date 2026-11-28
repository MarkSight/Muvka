"use client";

/**
 * 队列界面共用的任务查询与派生态：轮询任务列表，并挑出「本次渲染新进入终态」的任务给通知用。
 *
 * 数据通道：`/api/projects/<projectId>/tasks` → `useQuery(["tasks", projectId])` →
 * `deriveTaskQueue` 派生的快照 → 队列卡、回顾横幅、文档徽标。
 * 不变量：
 *   1. `["tasks", …]` 查询 key 的唯一来源是本模块的 `tasksQueryKey`（INV-1 单一 owner）；
 *      消费方（`invalidateTasksQuery`、`ConnectionStatusLight`、各页面、预热清单）一律
 *      import 它，禁止手写 key 字面量（`queryOwnership.test.ts` 有源码 tripwire）。
 *   2. `newlyTerminalSinceLastRender` 只报相对上一份快照新进入终态的任务；没有上一份（首屏）不报，
 *      否则一进页面就会把历史任务通知一遍。
 *   3. 上一份快照只在同一 `projectId` 内比较，切项目后重新开始。
 * 时序：30 秒轮询只是兜底，真正的刷新来自失效（提交任务后、任务结束时）；别把轮询间隔当实时性来源。
 */

import { api } from "@/lib/api";
import { TASK_BATCH_MAX_IDS } from "@/lib/taskBatch";
import type { TaskState, TaskType } from "@muvka/shared";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";

/** 兜底轮询间隔，单位毫秒。 */
export const TASK_QUEUE_REFETCH_INTERVAL_MS = 30_000;

/** 顺序提交本次确认的任务，汇总服务端实际删除、跳过的条数。请求失败即停。 */
export async function deleteSelectedTasks(projectId: string, selectedIds: readonly string[]) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/tasks`;
  let deleted = 0;
  let skipped = 0;
  for (let offset = 0; offset < selectedIds.length; offset += TASK_BATCH_MAX_IDS) {
    const taskIds = selectedIds.slice(offset, offset + TASK_BATCH_MAX_IDS);
    const batch = await api<{ deleted: string[]; skipped: { id: string; reason: string }[] }>(
      path,
      {
        method: "POST",
        json: { action: "delete_batch", taskIds },
      },
    );
    deleted += batch.deleted.length;
    skipped += batch.skipped.length;
  }
  return { deleted, skipped };
}

/**
 * 轮询选项：默认只在页面可见时轮询；调用方（系统通知）在窗口未激活且还有活动任务时传 true，
 * 让后台页面也保持 30 秒轮询——后台页面的项目事件流 30 秒后会断开，不轮询就看不到任务结束。
 */
export function taskQueueRefetchOptions(refetchInBackground: boolean) {
  return {
    refetchInterval: TASK_QUEUE_REFETCH_INTERVAL_MS,
    refetchIntervalInBackground: refetchInBackground,
  };
}
/** 终态集合；与 `isTerminalTaskState` 同一口径。 */
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

/** 队列界面的筛选；`all` 是不过滤。 */
export type TaskQueueFilter = "all" | "succeeded" | "failed";

/** 队列界面渲染的一行任务，来自 `/api/projects/<projectId>/tasks`。 */
export interface TaskRow {
  id: string;
  projectId: string;
  type: TaskType;
  /** 任务作用的对象；null 表示没有可跳转的目标。 */
  relatedObject: { kind: string; id: string } | null;
  /** 实际用的模型；null 表示未指定或服务端还没解析。 */
  model: string | null;
  /** 入库时的描述文本；展示时经 `taskDescription` 换成当前语言的句柄。 */
  description: string;
  state: TaskState;
  /** 开始时间，epoch 毫秒；null 表示还没开始。 */
  startTime: number | null;
  /** 结束时间，epoch 毫秒；null 表示还没结束（运行中的任务用当前时间累计时长）。 */
  endTime: number | null;
  /** 失败原因；null 表示没有失败原因。 */
  failureReason: string | null;
  retryCount: number;
  /** 创建时间，epoch 毫秒。 */
  createdAt: number;
  /** 创建时的元数据（如分集 id），结果导航要用；可能缺失。 */
  payload?: Record<string, unknown>;
}

/** 一次渲染派生出的队列视图；`snapshot` 要留给下一次渲染比对终态迁移。 */
export interface TaskQueueSnapshot {
  /** 本次派生的任务 id → 状态，供下一次渲染比对终态迁移。 */
  snapshot: Map<string, TaskState>;
  tasks: TaskRow[];
  /** 活动任务数（`pending` 加 `running`），用于「还在忙」的界面与权限请求判断。 */
  activeCount: number;
  /** 按状态筛选；`all` 直接返回原数组，不复制。 */
  byFilter: (filter: TaskQueueFilter) => TaskRow[];
  /** 相对上一份快照新进入终态的任务，顺序跟随 `tasks`。 */
  newlyTerminalSinceLastRender: TaskRow[];
}

/**
 * 项目维度的任务列表 key，全仓唯一 owner：所有 `["tasks", …]` 的查询、失效与预热一律消费
 * 本函数，不手写字面量。
 * `projectId` 为 `null`/`undefined` 时归一成 `["tasks", null]`——那是 `ConnectionStatusLight`
 * 在无项目场景禁用查询用的停车位 key，不发请求也不会有数据。
 */
export function tasksQueryKey(
  projectId: string | null | undefined,
): readonly ["tasks", string | null] {
  return ["tasks", projectId ?? null];
}

/** 成功 / 失败 / 已取消算终态；`pending` 与 `running` 不是。 */
export function isTerminalTaskState(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.has(state);
}

/**
 * 从任务列表与上一份快照派生队列视图。
 *
 * `previousSnapshot` 为 null 表示没有可比对的上一份（首屏或刚切项目），这时不报终态迁移，
 * 避免把历史任务当成刚结束。返回的 `snapshot` 由调用方保存给下一次渲染用。
 */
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
 * 订阅项目的任务列表；项目切换时失效已经会刷新这个 key，30 秒轮询只是低频兜底。
 *
 * 数据通道：`/api/projects/<projectId>/tasks` → react-query 缓存 → 派生态。
 * 隔离键：`["tasks", projectId]`，同一项目内所有队列界面共用一份缓存。
 * 清理：上一份快照存在 ref 里，`projectId` 变了就按「没有上一份」处理，不会拿旧项目的状态
 * 比对出新终态；查询缓存随 react-query 的生命周期回收，本 hook 不做额外清理。
 */
export function useTaskQueue(projectId: string, options: { refetchInBackground?: boolean } = {}) {
  const previous = useRef<{
    projectId: string;
    snapshot: Map<string, TaskState>;
  } | null>(null);
  const query = useQuery<{ tasks: TaskRow[] }>({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskRow[] }>(`/api/projects/${projectId}/tasks`),
    ...taskQueueRefetchOptions(options.refetchInBackground ?? false),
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
