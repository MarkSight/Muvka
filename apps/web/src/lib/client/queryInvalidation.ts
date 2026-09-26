/**
 * 查询失效的薄封装：把「失效哪个 key」收在调用方看得见的一处，避免各页面手写 key 写歪。
 */

import type { QueryClient } from "@tanstack/react-query";
import { tasksQueryKey } from "./taskQueueStore";

/** 返回一个闭包，调用时才失效给定 key；适合直接当回调传（mutation 的 `onSuccess` 等）。 */
export function invalidateQuery(queryClient: QueryClient, key: readonly unknown[]): () => void {
  return () => {
    queryClient.invalidateQueries({ queryKey: key as unknown[] });
  };
}

/**
 * 失效某个项目的任务列表；key 来自唯一 owner `taskQueueStore.tasksQueryKey`，
 * 本函数不再自持 key（改 key 只改 owner，失效自动跟上）。
 */
export function invalidateTasksQuery(queryClient: QueryClient, projectId: string): void {
  queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) });
}
