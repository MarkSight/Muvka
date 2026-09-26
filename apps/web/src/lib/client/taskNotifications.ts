"use client";

/**
 * 任务完成 / 失败的系统通知：人离开页面时替他把最后一批任务盯完。
 *
 * 数据通道：`useTaskQueue` 的 `activeCount` 与 `newlyTerminalSinceLastRender` → Notification API；
 * 文案取当前语言字典。
 * 不变量：
 *   1. 一个会话最多请求一次通知权限：内存标记挡住同一次会话里的重复请求，sessionStorage 键挡住
 *      刷新之后的重复请求。
 *   2. 只为本次渲染新进入终态的任务发通知，同一任务 id 只发一次；标签页可见时不发——用户正看着，
 *      再弹系统通知是打扰。
 *   3. 浏览器不给通知能力、用户拒绝、权限存储不可用时全程静默，不影响队列界面。
 * 边界：只读任务列表，不改任务状态，也不负责把用户拉回页面。
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskState } from "@markartland/shared";
import { useEffect, useRef, useState } from "react";
import { useTaskQueue } from "./taskQueueStore";

/** sessionStorage 键：值为 `"1"` 表示本会话已经向用户要过通知权限。 */
export const TASK_NOTIFICATION_PERMISSION_SESSION_KEY =
  "markartland.taskNotifications.permissionRequested";

type NotificationLabels = Pick<
  Dict,
  | "taskNotificationSuccessTitle"
  | "taskNotificationSuccessBody"
  | "taskNotificationFailureTitle"
  | "taskNotificationFailureBody"
>;

/** 通知文案：成功用成功组，其余终态（失败、已取消）统一用失败组。 */
export interface TaskNotificationCopy {
  title: string;
  body: string;
}

/** 本次会话是否已经请求过权限；刷新页面后由 sessionStorage 接手。 */
let permissionRequestAttemptedInMemory = false;

/** 当前环境有没有 Notification；SSR 与不支持的老浏览器返回 null。 */
function notificationApi(): typeof Notification | null {
  return typeof Notification === "undefined" ? null : Notification;
}

/** 内存标记或 sessionStorage 任一为真即算请求过；storage 读不到时只看内存标记。 */
function hasRecordedPermissionRequest(): boolean {
  if (permissionRequestAttemptedInMemory) return true;
  try {
    return window.sessionStorage.getItem(TASK_NOTIFICATION_PERMISSION_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

/** 先立内存标记再写 sessionStorage：storage 写不进去也不会在同一次会话里反复弹权限框。 */
function recordPermissionRequest(): void {
  permissionRequestAttemptedInMemory = true;
  try {
    window.sessionStorage.setItem(TASK_NOTIFICATION_PERMISSION_SESSION_KEY, "1");
  } catch {
    // 存储只是可选手段，内存标记已经能挡住同一次会话里的重复请求。
  }
}

/** 成功任务给成功文案，其余终态给失败文案；调用方负责先判定是不是终态。 */
export function taskNotificationCopy(
  state: TaskState,
  labels: NotificationLabels,
): TaskNotificationCopy {
  if (state === "succeeded") {
    return {
      title: labels.taskNotificationSuccessTitle,
      body: labels.taskNotificationSuccessBody,
    };
  }
  return {
    title: labels.taskNotificationFailureTitle,
    body: labels.taskNotificationFailureBody,
  };
}

/**
 * 该不该在此时请求通知权限：四个条件同时成立——标签页已切到后台、还有活动任务、权限仍是
 * `default`（没被拒也没给过）、本次会话没请求过。纯函数，便于直接测这些组合。
 */
export function shouldRequestNotificationPermission(
  visibilityState: DocumentVisibilityState,
  activeCount: number,
  permission: NotificationPermission,
  alreadyRequested: boolean,
): boolean {
  return (
    visibilityState === "hidden" && activeCount > 0 && permission === "default" && !alreadyRequested
  );
}

/**
 * 离开页面且有任务在跑时请求一次通知权限。
 *
 * 返回 null 表示这次不请求（条件不满足，或浏览器没有 Notification 能力），调用方无需处理。
 * 返回 Promise 时已经记下「请求过」再调浏览器；用户拒绝的异常也吞掉，回落到当前权限值。
 */
export function requestNotificationPermissionIfNeeded(
  activeCount: number,
): Promise<NotificationPermission | null> | null {
  const api = notificationApi();
  if (
    typeof document === "undefined" ||
    !api ||
    !shouldRequestNotificationPermission(
      document.visibilityState,
      activeCount,
      api.permission,
      hasRecordedPermissionRequest(),
    )
  ) {
    return null;
  }

  recordPermissionRequest();
  return api.requestPermission().catch(() => api.permission);
}

/** 当前标签页可见性；没有 `document`（SSR）时按可见处理。 */
function currentVisibility(): DocumentVisibilityState {
  return typeof document === "undefined" ? "visible" : document.visibilityState;
}

/** 发一条系统通知；权限不是 granted 时静默跳过，构造异常也吞掉——通知只是可选能力。 */
function dispatchTaskNotification(copy: TaskNotificationCopy): void {
  const api = notificationApi();
  if (!api || api.permission !== "granted") return;
  try {
    new api(copy.title, { body: copy.body });
  } catch {
    // 通知是浏览器的可选能力，失败不该影响队列。
  }
}

/**
 * 在项目布局里挂一次，负责权限请求与终态通知。
 *
 * 数据通道：`useTaskQueue(projectId)` → 本次渲染新进入终态的任务 → {@link dispatchTaskNotification}。
 * 隔离：已通知集合按任务 id 去重（id 全仓唯一），不按项目分桶；`projectId` 只用来取任务列表。
 * 清理：`visibilitychange` 监听随卸载移除；已通知集合与权限状态是组件内状态，切项目（布局重建）
 * 时会重置，最坏情况是同一批任务在新项目下再通知一次。
 * `activeCount` 走 ref 传给事件处理函数，避免活动任务数一变就重挂监听。
 */
export function useTaskNotifications(projectId: string): void {
  const { t } = useI18n();
  const { activeCount, newlyTerminalSinceLastRender } = useTaskQueue(projectId);
  const activeCountRef = useRef(activeCount);
  const notifiedTaskIds = useRef(new Set<string>());
  const [visibilityState, setVisibilityState] = useState(currentVisibility);
  const [permission, setPermission] = useState<NotificationPermission>(() => {
    return notificationApi()?.permission ?? "denied";
  });

  activeCountRef.current = activeCount;

  useEffect(() => {
    if (typeof document === "undefined") return;

    const onVisibilityChange = () => {
      const nextVisibility = document.visibilityState;
      setVisibilityState(nextVisibility);
      if (nextVisibility !== "hidden") return;

      const result = requestNotificationPermissionIfNeeded(activeCountRef.current);
      if (result)
        void result.then((nextPermission) => nextPermission && setPermission(nextPermission));
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  useEffect(() => {
    if (visibilityState !== "hidden" || permission !== "granted") return;

    for (const task of newlyTerminalSinceLastRender) {
      if (task.state !== "succeeded" && task.state !== "failed" && task.state !== "cancelled") {
        continue;
      }
      if (notifiedTaskIds.current.has(task.id)) continue;
      notifiedTaskIds.current.add(task.id);
      dispatchTaskNotification(taskNotificationCopy(task.state, t));
    }
  }, [newlyTerminalSinceLastRender, permission, t, visibilityState]);
}
