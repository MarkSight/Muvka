"use client";

/**
 * 侧栏折叠状态的唯一 owner，所有 AppSidebar 宿主共用（创作首页、项目列表、项目工作区）。
 *
 * 侧栏有两种宽度：完整列表与单图标列。判定顺序：
 *   1. 视口 < 768px：永不折叠（此时宿主把它当抽屉用）；
 *   2. 否则看观看者的偏好：`collapsed` / `expanded`，或默认的 `auto`——`auto` 在低于
 *      `AUTO_COLLAPSE_BELOW` 时折叠，把宽度留给画布。
 * 手动切换会写一个显式偏好；只有切换结果与 `auto` 当时会给的一致时才退回 `auto`，这样之后改窗口大小
 * 仍然按预期响应。偏好存在 localStorage（每个浏览器一份，读写都有 try/catch 兜底），同时存在模块级
 * 变量里，让宿主栅格与侧栏从同一个值渲染。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

/** 观看者的折叠偏好；`auto` 不落盘（写入即删除键），表示「按视口宽度决定」。 */
export type SidebarPreference = "auto" | "collapsed" | "expanded";

/** 单位 px：`auto` 偏好下低于此宽度就折叠，与画布的可用宽度配套。 */
export const AUTO_COLLAPSE_BELOW = 1280;
/** 单位 px：低于此宽度宿主改用抽屉形态展示侧栏，折叠不再适用。 */
export const DRAWER_BELOW = 768;
/** localStorage 键；键不存在等价于 `auto`。 */
export const SIDEBAR_PREFERENCE_KEY = "mal.sidebar.preference";

/**
 * 纯函数：偏好加视口宽度，算出是否折叠。
 *
 * 抽屉宽度以下一律不折叠（哪怕偏好写着 collapsed）；`auto` 只在窄于 `AUTO_COLLAPSE_BELOW` 时折叠。
 */
export function resolveSidebarCollapsed(
  preference: SidebarPreference,
  viewportWidth: number,
): boolean {
  if (viewportWidth < DRAWER_BELOW) return false;
  if (preference === "collapsed") return true;
  if (preference === "expanded") return false;
  return viewportWidth < AUTO_COLLAPSE_BELOW;
}

/**
 * 手动切换后该写什么偏好：想要的宽度与 `auto` 当前会给的一致就写回 `auto`（保持随视口自适应），
 * 否则写死 `collapsed` 或 `expanded`。
 */
export function toggledSidebarPreference(
  collapsed: boolean,
  viewportWidth: number,
): SidebarPreference {
  const wanted = !collapsed;
  if (resolveSidebarCollapsed("auto", viewportWidth) === wanted) return "auto";
  return wanted ? "collapsed" : "expanded";
}

/** 读偏好：只认 `collapsed` 与 `expanded`，其它值（含缺失）当 `auto`；存储不可用也当 `auto`。 */
function readPreference(): SidebarPreference {
  try {
    const stored = window.localStorage.getItem(SIDEBAR_PREFERENCE_KEY);
    return stored === "collapsed" || stored === "expanded" ? stored : "auto";
  } catch {
    return "auto";
  }
}

// 模块级单例：null 表示还没读过存储（首次读取才碰 localStorage，SSR 期间不访问 window）；
// listeners 是 useSyncExternalStore 的订阅集合。
let preference: SidebarPreference | null = null;
const listeners = new Set<() => void>();

/** 当前偏好：首次调用时读一次存储，之后一律用内存值（同一页面的组件不会各读一份）。 */
function currentPreference(): SidebarPreference {
  if (preference === null) preference = typeof window === "undefined" ? "auto" : readPreference();
  return preference;
}

/**
 * 写偏好：先更新内存值，再落盘（`auto` 删除键），最后通知订阅者。
 *
 * 存储写入失败（隐私窗口、配额）只影响下次打开页面，内存值照常生效。
 */
export function setSidebarPreference(next: SidebarPreference): void {
  preference = next;
  try {
    if (next === "auto") window.localStorage.removeItem(SIDEBAR_PREFERENCE_KEY);
    else window.localStorage.setItem(SIDEBAR_PREFERENCE_KEY, next);
  } catch {
    // 存储不可用（隐私窗口）也不影响本次会话，内存值照样生效。
  }
  for (const listener of listeners) listener();
}

/** `useSyncExternalStore` 的订阅：登记回调，返回退订函数。 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 视口宽度：初次渲染用传入的 `initial`，挂载后立刻用真实宽度纠正并跟随 resize。
 * 不做节流——resize 回调里只做一次数字比较。
 */
function useViewportWidth(initial: number): number {
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return width;
}

/**
 * 当前视口是否窄到该用抽屉承载侧栏（< `DRAWER_BELOW`）。
 *
 * 首次渲染按桌面宽度算（SSR 与水合一致），挂载后用真实宽度纠正；抽屉宿主（`SidebarDrawer`）与
 * 需要给页头让位的布局共用这一个判定，不各写一套断点。
 */
export function useIsDrawerViewport(initialWidth = AUTO_COLLAPSE_BELOW): boolean {
  return useViewportWidth(initialWidth) < DRAWER_BELOW;
}

/** `useSidebarCollapse` 的返回值，也是 `SidebarCollapseContext` 的载荷。 */
export interface SidebarCollapseState {
  /** 偏好与视口合取后的结果；抽屉宽度下恒为 false。 */
  collapsed: boolean;
  toggle: () => void;
  /** 只展开（例如折叠态的搜索图标被按下），已经展开时不动。 */
  expand: () => void;
}

/**
 * `initialWidth` 是测量前的渲染宽度（SSR 与静态测试）：默认取 `AUTO_COLLAPSE_BELOW`，
 * 首屏因此是完整侧栏，与折叠功能之前的 DOM 一致。
 *
 * 订阅隔离：偏好走模块级 store（`useSyncExternalStore`），视口宽度各算各的；SSR 快照固定 `auto`。
 */
export function useSidebarCollapse(initialWidth = AUTO_COLLAPSE_BELOW): SidebarCollapseState {
  const pref = useSyncExternalStore(subscribe, currentPreference, () => "auto" as const);
  const width = useViewportWidth(initialWidth);
  const collapsed = resolveSidebarCollapsed(pref, width);
  const toggle = useCallback(
    () => setSidebarPreference(toggledSidebarPreference(collapsed, width)),
    [collapsed, width],
  );
  const expand = useCallback(() => {
    if (collapsed) setSidebarPreference(toggledSidebarPreference(true, width));
  }, [collapsed, width]);
  return { collapsed, toggle, expand };
}

/**
 * 插槽内容读取的上下文；由 `AppSidebar` 用宿主传入的 `collapsible` 与自身折叠状态合成后下发。
 * 默认值是「不折叠 + 空动作」，让没套 Provider 的独立渲染也能工作。
 */
export const SidebarCollapseContext = createContext<SidebarCollapseState>({
  collapsed: false,
  toggle: () => {},
  expand: () => {},
});

/** 插槽内容读它渲染紧凑形态（图标按钮、字母缩写、只留头像等）。 */
export function useSidebarSlot(): SidebarCollapseState {
  return useContext(SidebarCollapseContext);
}
