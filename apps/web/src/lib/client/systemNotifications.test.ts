import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATIONS_ENABLED_STORAGE_KEY,
  agentNotificationCopy,
  isWindowInactive,
  readNotificationsEnabled,
  requestNotificationPermissionIfNeeded,
  shouldRequestNotificationPermission,
  taskNotificationCopy,
  writeNotificationsEnabled,
} from "./systemNotifications";

const labels = {
  taskNotificationSuccessTitle: "Task completed",
  taskNotificationSuccessBody: "A task finished successfully.",
  taskNotificationFailureTitle: "Task failed",
  taskNotificationFailureBody: "A task failed and can be retried.",
  agentNotificationRepliedTitle: "Agent replied",
  agentNotificationRepliedBody: "“{title}” has a new reply.",
  agentNotificationApprovalTitle: "Approval needed",
  agentNotificationApprovalBody: "“{title}” is waiting for you to approve a tool.",
  agentNotificationQuestionTitle: "The agent has a question",
  agentNotificationQuestionBody: "“{title}” is waiting for your answer.",
  agentNotificationFailedTitle: "Agent reply failed",
  agentNotificationFailedBody: "“{title}” stopped with an error. Open it to retry.",
};

afterEach(() => vi.unstubAllGlobals());

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  vi.stubGlobal("window", { localStorage: storage, dispatchEvent: () => true });
  return data;
}

describe("window inactivity", () => {
  it("is inactive when hidden or when the window lost focus", () => {
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => true });
    expect(isWindowInactive()).toBe(true);
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => false });
    expect(isWindowInactive()).toBe(true);
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    expect(isWindowInactive()).toBe(false);
  });

  it("桌面壳主进程报告不可见时按未激活处理（Electron 最小化信号不翻转的兜底）", () => {
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    window.dispatchEvent(new CustomEvent("muvka:window-visibility", { detail: { active: false } }));
    expect(isWindowInactive()).toBe(true);
    window.dispatchEvent(new CustomEvent("muvka:window-visibility", { detail: { active: true } }));
    expect(isWindowInactive()).toBe(false);
  });
});

describe("notification preference", () => {
  it("defaults to on and reads the stored flag", () => {
    stubStorage();
    expect(readNotificationsEnabled()).toBe(true);
    stubStorage({ [NOTIFICATIONS_ENABLED_STORAGE_KEY]: "0" });
    expect(readNotificationsEnabled()).toBe(false);
    stubStorage({ [NOTIFICATIONS_ENABLED_STORAGE_KEY]: "1" });
    expect(readNotificationsEnabled()).toBe(true);
  });

  it("writes 1 or 0 under the documented key", () => {
    const data = stubStorage();
    writeNotificationsEnabled(false);
    expect(data.get("muvka.notifications.enabled")).toBe("0");
    writeNotificationsEnabled(true);
    expect(data.get("muvka.notifications.enabled")).toBe("1");
  });

  it("treats unavailable storage as on without throwing", () => {
    vi.stubGlobal("window", {
      get localStorage(): never {
        throw new Error("blocked");
      },
      dispatchEvent: () => true,
    });
    expect(readNotificationsEnabled()).toBe(true);
    expect(() => writeNotificationsEnabled(false)).not.toThrow();
  });
});

describe("permission request gate", () => {
  const base = {
    enabled: true,
    inactive: true,
    hasActiveWork: true,
    permission: "default" as NotificationPermission,
    alreadyRequested: false,
  };

  it("requests only when enabled, inactive, busy, default and not requested yet", () => {
    expect(shouldRequestNotificationPermission(base)).toBe(true);
    expect(shouldRequestNotificationPermission({ ...base, enabled: false })).toBe(false);
    expect(shouldRequestNotificationPermission({ ...base, inactive: false })).toBe(false);
    expect(shouldRequestNotificationPermission({ ...base, hasActiveWork: false })).toBe(false);
    expect(shouldRequestNotificationPermission({ ...base, permission: "denied" })).toBe(false);
    expect(shouldRequestNotificationPermission({ ...base, alreadyRequested: true })).toBe(false);
  });

  it("does not request permission when the browser API is absent", () => {
    vi.stubGlobal("Notification", undefined);
    expect(
      requestNotificationPermissionIfNeeded({ enabled: true, hasActiveWork: true }),
    ).toBeNull();
  });
});

describe("notification copy", () => {
  it("uses success copy for succeeded tasks and retry copy otherwise", () => {
    expect(taskNotificationCopy("succeeded", labels)).toEqual({
      title: "Task completed",
      body: "A task finished successfully.",
    });
    for (const state of ["failed", "cancelled"] as const) {
      expect(taskNotificationCopy(state, labels)).toEqual({
        title: "Task failed",
        body: "A task failed and can be retried.",
      });
    }
  });

  it("maps each agent attention kind to its title and interpolates the conversation title", () => {
    expect(agentNotificationCopy("agent_replied", "Plan", labels)).toEqual({
      title: "Agent replied",
      body: "“Plan” has a new reply.",
    });
    expect(agentNotificationCopy("agent_needs_approval", "Plan", labels).title).toBe(
      "Approval needed",
    );
    expect(agentNotificationCopy("agent_has_question", "Plan", labels).body).toBe(
      "“Plan” is waiting for your answer.",
    );
    expect(agentNotificationCopy("agent_failed", "Plan", labels).title).toBe("Agent reply failed");
  });
});
