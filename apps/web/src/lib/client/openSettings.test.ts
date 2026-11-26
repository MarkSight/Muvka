/**
 * 全局设置打开通道测试（D-1401 / D-1402）：
 * 验证分区值域校验、事件发布订阅、未知分区安全回退与监听注销防泄漏。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_SECTIONS,
  getOpenSettingsSubscriberCount,
  isValidSettingsSection,
  normalizeSettingsSection,
  openSettings,
  subscribeOpenSettings,
} from "./openSettings";
import type { SettingsSection } from "./openSettings";

describe("openSettings channel (D-1401 / D-1402)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("D-1401 分区值域校验与归一", () => {
    it("包含全仓 13 个合法设置分区", () => {
      expect(SETTINGS_SECTIONS).toEqual([
        "general",
        "automation",
        "project",
        "persona",
        "memory",
        "connections",
        "services",
        "scenarios",
        "skillRoutes",
        "storage",
        "commerce",
        "account",
        "usage",
      ]);
    });

    it("合法分区识别为 true 并原样归一", () => {
      for (const section of SETTINGS_SECTIONS) {
        expect(isValidSettingsSection(section)).toBe(true);
        expect(normalizeSettingsSection(section)).toBe(section);
      }
    });

    it("未知分区、非字符串或空值识别为 false 并归一为 undefined", () => {
      expect(isValidSettingsSection("invalid_section")).toBe(false);
      expect(normalizeSettingsSection("invalid_section")).toBeUndefined();
      expect(isValidSettingsSection(null)).toBe(false);
      expect(normalizeSettingsSection(null)).toBeUndefined();
      expect(isValidSettingsSection(undefined)).toBe(false);
      expect(normalizeSettingsSection(undefined)).toBeUndefined();
      expect(isValidSettingsSection(123)).toBe(false);
      expect(normalizeSettingsSection(123)).toBeUndefined();
    });
  });

  describe("D-1402 发布订阅与事件分发", () => {
    it("调用 openSettings 通知所有订阅者对应规整分区", () => {
      const listener = vi.fn();
      const unsubscribe = subscribeOpenSettings(listener);

      openSettings("connections");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("connections");

      openSettings("general");
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledWith("general");

      unsubscribe();
    });

    it("未传参调用 openSettings 时向订阅者传递 undefined（由宿主与模态回退默认）", () => {
      const listener = vi.fn();
      const unsubscribe = subscribeOpenSettings(listener);

      openSettings();
      expect(listener).toHaveBeenCalledWith(undefined);

      unsubscribe();
    });

    it("未知分区调用 openSettings 时安全回退传递 undefined", () => {
      const listener = vi.fn();
      const unsubscribe = subscribeOpenSettings(listener);

      openSettings("non_existent_section" as unknown as SettingsSection);
      expect(listener).toHaveBeenCalledWith(undefined);

      unsubscribe();
    });

    it("浏览器环境中同时触发 window CustomEvent", () => {
      const customEventListener = vi.fn();
      window.addEventListener("mal:open-settings", customEventListener);

      openSettings("services");
      expect(customEventListener).toHaveBeenCalled();
      const event = customEventListener.mock.calls[0]?.[0] as CustomEvent<{ section?: string }>;
      expect(event.detail?.section).toBe("services");

      window.removeEventListener("mal:open-settings", customEventListener);
    });

    it("取消订阅后不再接收事件，且订阅计数清零防泄漏", () => {
      const initialCount = getOpenSettingsSubscriberCount();
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      const unsub1 = subscribeOpenSettings(listener1);
      const unsub2 = subscribeOpenSettings(listener2);
      expect(getOpenSettingsSubscriberCount()).toBe(initialCount + 2);

      openSettings("account");
      expect(listener1).toHaveBeenCalledWith("account");
      expect(listener2).toHaveBeenCalledWith("account");

      unsub1();
      expect(getOpenSettingsSubscriberCount()).toBe(initialCount + 1);

      openSettings("storage");
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledWith("storage");

      unsub2();
      expect(getOpenSettingsSubscriberCount()).toBe(initialCount);
    });
  });
});
