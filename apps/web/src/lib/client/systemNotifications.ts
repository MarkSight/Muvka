"use client";

/**
 * 系统通知的唯一 owner：窗口不在眼前时，替用户盯完任务终态与 Agent 回复 / 待审批 / 待回答 / 失败。
 *
 * 数据通道：
 *   - 任务：`useTaskQueue` 的 `activeCount` 与 `newlyTerminalSinceLastRender`；
 *   - Agent：查询 `["agent-attention", projectId]` 读会话列表，经 `agentAttentionEvents` 比对出事件；
 *   → Notification API；文案取当前语言字典。
 * 不变量：
 *   1. 「窗口未激活」= 页面隐藏或失去焦点（`isWindowInactive`）：桌面壳窗口被别的窗口挡住时页面仍是
 *      visible，只看可见性会漏掉；用户正看着时不发，再弹系统通知是打扰。
 *   2. 一个会话最多自动请求一次通知权限：内存标记挡住同一次会话里的重复请求，sessionStorage 键挡住
 *      刷新之后的重复请求；设置页里用户手势触发的请求不受此限。
 *   3. 发送条件 = 偏好开关开 + 权限 granted + 窗口未激活；同一任务 id、同一 Agent 事件键只发一次。
 *   4. Agent 查询只在窗口未激活时运行：转入未激活先取一次作为基线（不产生事件），之后仅在有活动或
 *      待输入会话时每 10 秒后台轮询；重新激活即停。激活期间界面本身是实时的，不需要它。
 *   5. 浏览器不给通知能力、用户拒绝、存储不可用时全程静默，不影响队列界面。
 * 边界：只读任务与会话列表，不改任何状态；任务通知点击只聚焦窗口，Agent 通知点击跳到 Agent 页。
 */

import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskState } from "@muvka/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type AgentAttentionKind,
  type AgentConversationItem,
  type AgentTurnSummary,
  agentAttentionEventKey,
  agentAttentionEvents,
  agentAttentionSnapshot,
  hasAgentAttentionWork,
} from "./agentAttentionEvents";
import { useTaskQueue } from "./taskQueueStore";

/** sessionStorage 键：值为 `"1"` 表示本会话已经向用户要过通知权限。 */
export const NOTIFICATION_PERMISSION_SESSION_KEY = "muvka.notifications.permissionRequested";
/** localStorage 键：`"1"` / `"0"`，缺省视为开。每个窗口 / 设备各自一份，与主题、语言同类。 */
export const NOTIFICATIONS_ENABLED_STORAGE_KEY = "muvka.notifications.enabled";
/** Agent 后台轮询间隔，单位毫秒。 */
export const AGENT_ATTENTION_REFETCH_INTERVAL_MS = 10_000;

/** 偏好在同页变化的自定义事件（`storage` 事件只在其他标签页触发）。 */
const NOTIFICATIONS_ENABLED_CHANGE_EVENT = "muvka:notifications-enabled-change";

/** Agent 注意事件查询 key；全仓唯一来源。 */
export function agentAttentionQueryKey(projectId: string) {
  return ["agent-attention", projectId] as const;
}

type TaskNotificationLabels = Pick<
  Dict,
  | "taskNotificationSuccessTitle"
  | "taskNotificationSuccessBody"
  | "taskNotificationFailureTitle"
  | "taskNotificationFailureBody"
>;

type AgentNotificationLabels = Pick<
  Dict,
  | "agentNotificationRepliedTitle"
  | "agentNotificationRepliedBody"
  | "agentNotificationApprovalTitle"
  | "agentNotificationApprovalBody"
  | "agentNotificationQuestionTitle"
  | "agentNotificationQuestionBody"
  | "agentNotificationFailedTitle"
  | "agentNotificationFailedBody"
>;

/** 通知文案：标题与正文。 */
export interface NotificationCopy {
  title: string;
  body: string;
}

/** 本次会话是否已经请求过权限；刷新页面后由 sessionStorage 接手。 */
let permissionRequestAttemptedInMemory = false;

/** 当前环境有没有 Notification；SSR 与不支持的老浏览器返回 null。 */
function notificationApi(): typeof Notification | null {
  return typeof Notification === "undefined" ? null : Notification;
}

/**
 * 桌面壳主进程同步的窗口状态（`muvka:window-visibility`，desktop-main 经 executeJavaScript 派发）：
 * Electron(Windows) 最小化 / 被遮挡时页面的 visibilityState 与 hasFocus 都不翻转（2026-11-06 桌面
 * 冒烟实证），该事件是桌面壳里唯一可靠的窗口状态来源；浏览器壳没有这个事件，保持原信号。
 * 只在桌面壳里会收到，模块级记存最后一次状态即可（事件本身就是全量状态，不依赖顺序）。
 */
let desktopWindowActive = true;
if (typeof window !== "undefined") {
  window.addEventListener("muvka:window-visibility", (event) => {
    desktopWindowActive = (event as CustomEvent<{ active: boolean }>).detail.active;
  });
}

/** 窗口未激活：页面隐藏、窗口失去焦点，或桌面壳主进程报告窗口不可见。没有 `document`（SSR）时按激活处理。 */
export function isWindowInactive(): boolean {
  if (typeof document === "undefined") return false;
  if (!desktopWindowActive) return true;
  return document.visibilityState === "hidden" || !document.hasFocus();
}

/** 订阅「窗口是否未激活」；监听 `visibilitychange`、`focus`、`blur`，随卸载移除。 */
export function useWindowInactive(): boolean {
  const [inactive, setInactive] = useState(isWindowInactive);
  useEffect(() => {
    const update = () => setInactive(isWindowInactive());
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return inactive;
}

/** 读通知开关；缺省与存储不可用都按开处理。 */
export function readNotificationsEnabled(): boolean {
  try {
    return window.localStorage.getItem(NOTIFICATIONS_ENABLED_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

/** 写通知开关并通知同页订阅者；存储写不进去时静默（开关本次页面生命周期内不生效）。 */
export function writeNotificationsEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(NOTIFICATIONS_ENABLED_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // 存储是可选手段，写不进去不影响界面。
  }
  try {
    window.dispatchEvent(new Event(NOTIFICATIONS_ENABLED_CHANGE_EVENT));
  } catch {
    // 没有事件能力的环境（测试桩）无订阅者可通知。
  }
}

function subscribeNotificationsEnabled(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === NOTIFICATIONS_ENABLED_STORAGE_KEY) onChange();
  };
  window.addEventListener(NOTIFICATIONS_ENABLED_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(NOTIFICATIONS_ENABLED_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** 订阅通知开关：同页 setter 与跨标签 `storage` 事件都会刷新；服务端渲染按开。 */
export function useNotificationPreference(): readonly [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    subscribeNotificationsEnabled,
    readNotificationsEnabled,
    () => true,
  );
  return [enabled, writeNotificationsEnabled] as const;
}

/** 权限状态；`unavailable` 表示没有通知接口或不是安全上下文，这里无法使用通知。 */
export type NotificationPermissionState = NotificationPermission | "unavailable";

export function readNotificationPermissionState(): NotificationPermissionState {
  const api = notificationApi();
  if (!api || (typeof window !== "undefined" && window.isSecureContext === false)) {
    return "unavailable";
  }
  return api.permission;
}

/**
 * 通知权限状态与「用户手势里请求」的入口（设置页按钮、开关切到开时调用）。
 * 请求前先记下「已请求」，之后自动请求不会再弹；被拒绝的异常回落到当前权限值。
 */
export function useNotificationPermission() {
  const [state, setState] = useState<NotificationPermissionState>(readNotificationPermissionState);
  const request = useCallback(async () => {
    const api = notificationApi();
    if (!api || readNotificationPermissionState() !== "default") return;
    recordPermissionRequest();
    const next = await api.requestPermission().catch(() => api.permission);
    setState(next);
  }, []);
  return { state, setState, request } as const;
}

/** 内存标记或 sessionStorage 任一为真即算请求过；storage 读不到时只看内存标记。 */
function hasRecordedPermissionRequest(): boolean {
  if (permissionRequestAttemptedInMemory) return true;
  try {
    return window.sessionStorage.getItem(NOTIFICATION_PERMISSION_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

/** 先立内存标记再写 sessionStorage：storage 写不进去也不会在同一次会话里反复弹权限框。 */
function recordPermissionRequest(): void {
  permissionRequestAttemptedInMemory = true;
  try {
    window.sessionStorage.setItem(NOTIFICATION_PERMISSION_SESSION_KEY, "1");
  } catch {
    // 存储只是可选手段，内存标记已经能挡住同一次会话里的重复请求。
  }
}

/** 成功任务给成功文案，其余终态给失败文案；调用方负责先判定是不是终态。 */
export function taskNotificationCopy(
  state: TaskState,
  labels: TaskNotificationLabels,
): NotificationCopy {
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

/** Agent 事件文案：标题固定，正文里的 `{title}` 换成会话标题。 */
export function agentNotificationCopy(
  kind: AgentAttentionKind,
  conversationTitle: string,
  labels: AgentNotificationLabels,
): NotificationCopy {
  const values = { title: conversationTitle };
  switch (kind) {
    case "agent_replied":
      return {
        title: labels.agentNotificationRepliedTitle,
        body: interpolateMessage(labels.agentNotificationRepliedBody, values),
      };
    case "agent_needs_approval":
      return {
        title: labels.agentNotificationApprovalTitle,
        body: interpolateMessage(labels.agentNotificationApprovalBody, values),
      };
    case "agent_has_question":
      return {
        title: labels.agentNotificationQuestionTitle,
        body: interpolateMessage(labels.agentNotificationQuestionBody, values),
      };
    case "agent_failed":
      return {
        title: labels.agentNotificationFailedTitle,
        body: interpolateMessage(labels.agentNotificationFailedBody, values),
      };
  }
}

/** 自动请求权限的条件输入。 */
export interface PermissionRequestGate {
  enabled: boolean;
  inactive: boolean;
  /** 有活动任务或活动 Agent 轮次。 */
  hasActiveWork: boolean;
  permission: NotificationPermission;
  alreadyRequested: boolean;
}

/**
 * 该不该在此时自动请求通知权限：开关开、窗口未激活、有活动工作、权限仍是 `default`、本次会话
 * 没请求过，五个条件同时成立。纯函数，便于直接测这些组合。
 */
export function shouldRequestNotificationPermission(gate: PermissionRequestGate): boolean {
  return (
    gate.enabled &&
    gate.inactive &&
    gate.hasActiveWork &&
    gate.permission === "default" &&
    !gate.alreadyRequested
  );
}

/**
 * 离开页面且有工作在跑时请求一次通知权限。
 *
 * 返回 null 表示这次不请求（条件不满足，或浏览器没有 Notification 能力），调用方无需处理。
 * 返回 Promise 时已经记下「请求过」再调浏览器；用户拒绝的异常也吞掉，回落到当前权限值。
 */
export function requestNotificationPermissionIfNeeded(input: {
  enabled: boolean;
  hasActiveWork: boolean;
}): Promise<NotificationPermission | null> | null {
  const api = notificationApi();
  if (
    typeof document === "undefined" ||
    !api ||
    !shouldRequestNotificationPermission({
      enabled: input.enabled,
      inactive: isWindowInactive(),
      hasActiveWork: input.hasActiveWork,
      permission: api.permission,
      alreadyRequested: hasRecordedPermissionRequest(),
    })
  ) {
    return null;
  }

  recordPermissionRequest();
  return api.requestPermission().catch(() => api.permission);
}

/** 发一条系统通知；权限不是 granted 时静默跳过，构造异常也吞掉——通知只是可选能力。 */
function dispatchNotification(
  copy: NotificationCopy,
  options: { tag?: string; onClick?: () => void } = {},
): void {
  const api = notificationApi();
  if (!api || api.permission !== "granted") return;
  try {
    const notification = new api(copy.title, { body: copy.body, tag: options.tag });
    notification.onclick = () => {
      window.focus();
      options.onClick?.();
      notification.close();
    };
  } catch {
    // 通知是浏览器的可选能力，失败不该影响队列。
  }
}

/**
 * 在项目布局里挂一次，负责权限请求、任务终态通知与 Agent 注意事件通知。
 *
 * 隔离：任务已通知集合按任务 id 去重（id 全仓唯一）；Agent 事件按 `sessionId:turnId:kind` 去重，
 * tag 带 projectId 前缀。组件内状态在切项目（布局重建）时重置，最坏情况是同一批事件再通知一次。
 * 清理：监听随卸载移除；查询缓存随 react-query 生命周期回收。
 */
export function useSystemNotifications(projectId: string): void {
  const { t } = useI18n();
  const router = useRouter();
  const [enabled] = useNotificationPreference();
  const inactive = useWindowInactive();
  const { state: permission, setState: setPermission } = useNotificationPermission();
  const [taskWork, setTaskWork] = useState(false);
  const { activeCount, newlyTerminalSinceLastRender } = useTaskQueue(projectId, {
    refetchInBackground: inactive && taskWork,
  });
  const notifiedTaskIds = useRef(new Set<string>());
  const notifiedAgentKeys = useRef(new Set<string>());
  const previousAgent = useRef<Map<string, AgentTurnSummary> | null>(null);
  const baselineAt = useRef(0);

  useEffect(() => setTaskWork(activeCount > 0), [activeCount]);

  const agentQuery = useQuery<{ conversations: AgentConversationItem[] }>({
    queryKey: agentAttentionQueryKey(projectId),
    queryFn: () =>
      api<{ conversations: AgentConversationItem[] }>(
        `/api/projects/${projectId}/agent/conversations?limit=20`,
      ),
    enabled: inactive && enabled,
    refetchInterval: (query) =>
      query.state.data && hasAgentAttentionWork(query.state.data.conversations)
        ? AGENT_ATTENTION_REFETCH_INTERVAL_MS
        : false,
    refetchIntervalInBackground: true,
  });
  const agentConversations = agentQuery.data?.conversations;
  const agentWork = agentConversations ? hasAgentAttentionWork(agentConversations) : false;

  // 每次转入未激活都重新建基线：丢掉上一份快照，并忽略早于此刻的缓存数据。
  useEffect(() => {
    if (!inactive) return;
    previousAgent.current = null;
    baselineAt.current = Date.now();
  }, [inactive]);

  useEffect(() => {
    if (!enabled || !inactive || permission === "unavailable") return;
    const result = requestNotificationPermissionIfNeeded({
      enabled,
      hasActiveWork: activeCount > 0 || agentWork,
    });
    if (result) void result.then((next) => next && setPermission(next));
  }, [activeCount, agentWork, enabled, inactive, permission, setPermission]);

  useEffect(() => {
    if (!enabled || !inactive || permission !== "granted") return;
    for (const task of newlyTerminalSinceLastRender) {
      if (task.state !== "succeeded" && task.state !== "failed" && task.state !== "cancelled") {
        continue;
      }
      if (notifiedTaskIds.current.has(task.id)) continue;
      notifiedTaskIds.current.add(task.id);
      dispatchNotification(taskNotificationCopy(task.state, t));
    }
  }, [enabled, inactive, newlyTerminalSinceLastRender, permission, t]);

  useEffect(() => {
    if (!inactive || !agentConversations || agentQuery.dataUpdatedAt < baselineAt.current) return;
    const events = agentAttentionEvents(previousAgent.current, agentConversations);
    previousAgent.current = agentAttentionSnapshot(agentConversations);
    if (!enabled || permission !== "granted") return;
    for (const event of events) {
      const key = agentAttentionEventKey(event);
      if (notifiedAgentKeys.current.has(key)) continue;
      notifiedAgentKeys.current.add(key);
      dispatchNotification(agentNotificationCopy(event.kind, event.title, t), {
        tag: `muvka:${projectId}:${key}`,
        onClick: () => router.push(`/p/${projectId}/agent`),
      });
    }
  }, [
    agentConversations,
    agentQuery.dataUpdatedAt,
    enabled,
    inactive,
    permission,
    projectId,
    router,
    t,
  ]);
}
