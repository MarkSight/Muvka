"use client";

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskState } from "@markartland/shared";
import { useEffect, useRef, useState } from "react";
import { useTaskQueue } from "./taskQueueStore";

export const TASK_NOTIFICATION_PERMISSION_SESSION_KEY =
  "markartland.taskNotifications.permissionRequested";

type NotificationLabels = Pick<
  Dict,
  | "taskNotificationSuccessTitle"
  | "taskNotificationSuccessBody"
  | "taskNotificationFailureTitle"
  | "taskNotificationFailureBody"
>;

export interface TaskNotificationCopy {
  title: string;
  body: string;
}

let permissionRequestAttemptedInMemory = false;

function notificationApi(): typeof Notification | null {
  return typeof Notification === "undefined" ? null : Notification;
}

function hasRecordedPermissionRequest(): boolean {
  if (permissionRequestAttemptedInMemory) return true;
  try {
    return window.sessionStorage.getItem(TASK_NOTIFICATION_PERMISSION_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

function recordPermissionRequest(): void {
  permissionRequestAttemptedInMemory = true;
  try {
    window.sessionStorage.setItem(TASK_NOTIFICATION_PERMISSION_SESSION_KEY, "1");
  } catch {
    // Storage is optional; the in-memory flag still prevents repeated prompts.
  }
}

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

/** Request once when leaving the page with work still active. */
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

function currentVisibility(): DocumentVisibilityState {
  return typeof document === "undefined" ? "visible" : document.visibilityState;
}

function dispatchTaskNotification(copy: TaskNotificationCopy): void {
  const api = notificationApi();
  if (!api || api.permission !== "granted") return;
  try {
    new api(copy.title, { body: copy.body });
  } catch {
    // Notification is an optional browser capability.
  }
}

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
