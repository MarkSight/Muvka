/**
 * 进程内的项目变更广播：任务状态迁移与远端候选恢复把「哪个项目、哪张表变了」推给订阅者，
 * SSE 路由（`app/api/projects/[projectId]/changes/stream`）再转成前端事件。
 *
 * 数据通道：`context.ts` 的任务观察者 → `publishProjectChanges` → 订阅者 → 项目变更 SSE。
 * 边界：只做进程内实时通知，不持久化、不跨进程；数据库仍是事实来源，事件丢了只是前端晚一步刷新，
 * 不需要补偿。订阅集合是模块级状态，SSE 连接断开必须调用返回的退订函数。
 */

import type { ProjectChange } from "@markartland/shared";

/** 一条广播：`changes` 是同一个项目内需要失效的域（见 `ProjectChange` 的构造入口 `projectChange`）。 */
export interface ProjectChangeEvent {
  projectId: string;
  changes: ProjectChange[];
}

type Listener = (event: ProjectChangeEvent) => void;

const listeners = new Set<Listener>();

/**
 * 广播一次变更；`changes` 为空时不发。
 *
 * 同步遍历监听者。本函数不吞异常——监听者抛错会中断其余监听者，所以调用方要包隔离
 * （`context.ts` 的 `safeObserver` 就是干这个的），别让通知失败影响任务状态迁移。
 */
export function publishProjectChanges(event: ProjectChangeEvent): void {
  if (event.changes.length === 0) return;
  for (const listener of listeners) listener(event);
}

/** 订阅变更，返回退订函数；重复调用退订是安全的，但每次订阅都要配一次退订，否则连接泄漏。 */
export function subscribeProjectChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
