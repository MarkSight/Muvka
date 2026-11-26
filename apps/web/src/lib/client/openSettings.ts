/**
 * 全局设置打开通道：提供从任意前端界面直跳指定设置分区的发布订阅事件通道。
 *
 * 数据通道：调用方 `openSettings(section)` → 内存发布订阅 + CustomEvent → `AccountDock` → `SettingsModal`。
 * 边界：本模块仅管理事件通知与分区归一，不持有弹窗渲染与 DOM 生命周期。
 * 不变量：
 *   1. `SETTINGS_SECTIONS` 是全仓设置分区的唯一定义来源，增删页签必须在此同步。
 *   2. 非法或未知分区一律规整为 `undefined`，由宿主与模态回退至当前上下文默认分区。
 *   3. 取消订阅必须清理所有监听句柄，不得泄漏内存或产生卸载后更新。
 */

/** 全仓设置弹窗支持的全部合法页签分区（D-1401 唯一事实源）。 */
export const SETTINGS_SECTIONS = [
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
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export type OpenSettingsListener = (section?: SettingsSection) => void;

const listeners = new Set<OpenSettingsListener>();

/** 判断入参是否属于已知设置分区。 */
export function isValidSettingsSection(section: unknown): section is SettingsSection {
  return typeof section === "string" && (SETTINGS_SECTIONS as readonly string[]).includes(section);
}

/** 规整设置分区；非已知分区回退为 undefined，交由宿主与模态降级至默认分区。 */
export function normalizeSettingsSection(section?: unknown): SettingsSection | undefined {
  return isValidSettingsSection(section) ? section : undefined;
}

/**
 * 订阅设置打开事件（D-1402 / D-1403）。
 *
 * 由持有设置弹窗的根宿主（`AccountDock`）在挂载时调用，返回清理函数。
 */
export function subscribeOpenSettings(listener: OpenSettingsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 获取当前处于活跃状态的订阅者数量（供单元测试断言无泄漏）。 */
export function getOpenSettingsSubscriberCount(): number {
  return listeners.size;
}

/**
 * 从任意组件打开全局设置到指定分区（D-1402）。
 *
 * 若未传或传入未知分区，宿主与模态会按当前上下文安全回退至默认分区。
 */
export function openSettings(section?: SettingsSection | string): void {
  const normalized = normalizeSettingsSection(section);
  for (const listener of listeners) {
    listener(normalized);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<{ section?: SettingsSection }>("mal:open-settings", {
        detail: { section: normalized },
      }),
    );
  }
}
