import { describe, expect, it, vi } from "vitest";
import {
  FAVICON_BADGE_MAX_DIGIT,
  formatDocumentBadgeTitle,
  formatFaviconBadgeCount,
  resolveBadgeFontFamily,
} from "./documentBadge";
import {
  requestNotificationPermissionIfNeeded,
  shouldRequestNotificationPermission,
  taskNotificationCopy,
} from "./taskNotifications";

const labels = {
  taskNotificationSuccessTitle: "Task completed",
  taskNotificationSuccessBody: "A task finished successfully.",
  taskNotificationFailureTitle: "Task failed",
  taskNotificationFailureBody: "A task failed and can be retried.",
};

describe("task notifications and document badges", () => {
  it("requests permission only while hidden with active work", () => {
    expect(shouldRequestNotificationPermission("hidden", 1, "default", false)).toBe(true);
    expect(shouldRequestNotificationPermission("visible", 1, "default", false)).toBe(false);
    expect(shouldRequestNotificationPermission("hidden", 0, "default", false)).toBe(false);
    expect(shouldRequestNotificationPermission("hidden", 1, "denied", false)).toBe(false);
    expect(shouldRequestNotificationPermission("hidden", 1, "default", true)).toBe(false);
  });

  it("uses success copy for succeeded tasks", () => {
    expect(taskNotificationCopy("succeeded", labels)).toEqual({
      title: "Task completed",
      body: "A task finished successfully.",
    });
  });

  it.each(["failed", "cancelled"] as const)("uses retry copy for %s tasks", (state) => {
    expect(taskNotificationCopy(state, labels)).toEqual({
      title: "Task failed",
      body: "A task failed and can be retried.",
    });
  });

  it("caps favicon numbers at nine plus", () => {
    expect(formatFaviconBadgeCount(0)).toBe("0");
    expect(formatFaviconBadgeCount(1)).toBe("1");
    expect(formatFaviconBadgeCount(FAVICON_BADGE_MAX_DIGIT)).toBe("9");
    expect(formatFaviconBadgeCount(FAVICON_BADGE_MAX_DIGIT + 1)).toBe("9+");
  });

  it("normalizes negative unread counts before rendering a badge", () => {
    expect(formatFaviconBadgeCount(-1)).toBe("0");
  });

  it("keeps the original title when there are no unread tasks", () => {
    expect(
      formatDocumentBadgeTitle("MarkArtLand", 0, { queueTitleBadge: "({count}) MarkArtLand" }),
    ).toBe("MarkArtLand");
  });

  it("prefixes the original title once for unread tasks", () => {
    expect(
      formatDocumentBadgeTitle("MarkArtLand", 3, { queueTitleBadge: "({count}) MarkArtLand" }),
    ).toBe("(3) MarkArtLand");
  });

  it("preserves localized badge templates", () => {
    expect(formatDocumentBadgeTitle("アプリ", 2, { queueTitleBadge: "({count}) アプリ" })).toBe(
      "(2) アプリ",
    );
  });

  it("reads the badge font family from --font-ui and trims it", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) =>
        name === "--font-ui" ? '  "MAL Inter", sans-serif ' : "",
    }));
    expect(resolveBadgeFontFamily()).toBe('"MAL Inter", sans-serif');
    vi.unstubAllGlobals();
  });

  it("falls back to sans-serif when --font-ui is empty or unreadable", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
    vi.stubGlobal("getComputedStyle", () => {
      throw new Error("blocked");
    });
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
    vi.unstubAllGlobals();
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
  });

  it("does not request permission when the browser API is absent", () => {
    vi.stubGlobal("Notification", undefined);
    expect(requestNotificationPermissionIfNeeded(2)).toBeNull();
    vi.unstubAllGlobals();
  });
});
