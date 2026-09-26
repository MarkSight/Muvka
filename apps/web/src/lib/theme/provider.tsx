"use client";

/**
 * 主题 Provider：把用户持久化的主题选择（`system`/`dark`/`light`）解析成具体配色，并写到 `<html>` 上
 * 让 CSS 变量生效。
 *
 * 数据通道：本 Provider → `useTheme` → 设置页与账号菜单；选择存在 `localStorage` 的 `mal_theme`。
 * 纯解析规则在 `./themes`（`parseThemeMode` / `resolveThemeMode` / `themeIdFor`）。
 * 同构：两个 useState 的初值都写死 `"dark"`，不读 `localStorage`——服务端与客户端首次渲染必须一致；
 * 首次绘制不闪是因为 `app/layout.tsx` 的启动脚本已经按同一套规则套好了主题，这里挂载后的 effect 只是把
 * 同一状态接到 React 里。
 * 不变量：
 *   1. `applyTheme` 是唯一写 DOM 的地方，且必须同时改 `<html>` 的 class、`data-theme`
 *      （`mal-dark`/`mal-light`）与 `color-scheme` 三处——CSS 变量与原生控件配色各认其中一部分。
 *   2. `mode === "system"` 时监听 `prefers-color-scheme` 变化并重解析，其余模式不监听。
 * 遗留：`Theme`、`theme`、`setTheme`、`toggleTheme` 保留给既有调用方，替代物与移除条件见各自标注。
 */

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import {
  type ResolvedTheme,
  type ThemeMode,
  parseThemeMode,
  resolveThemeMode,
  themeIdFor,
} from "./themes";

/** @deprecated 改用 `ResolvedTheme`；`useTheme` 的兼容成员清空后一起删除。 */
export type Theme = ResolvedTheme;

/** context 值；前四项是当前契约，后三项是兼容成员。 */
interface ThemeValue {
  /** 用户持久化的选择："system" | "dark" | "light"。 */
  mode: ThemeMode;
  /** 当前实际生效的配色（"dark" | "light"）。 */
  resolved: ResolvedTheme;
  /** `resolved` 对应的注册主题 id（如 "mal-dark"），写进 `data-theme`。 */
  themeId: string;
  setMode: (mode: ThemeMode) => void;
  /** @deprecated 改用 `resolved`。 */
  theme: Theme;
  /** @deprecated 改用 `setMode`；只接受 "dark" | "light"。 */
  setTheme: (theme: Theme) => void;
  /** @deprecated 改用 `setMode`；只在暗亮之间切换。 */
  toggleTheme: () => void;
}

/** 默认值是「深色 + 空函数」：脱离 Provider 使用不抛错，只是改了不生效。 */
const ThemeContext = createContext<ThemeValue>({
  mode: "dark",
  resolved: "dark",
  themeId: themeIdFor("dark"),
  setMode: () => {},
  theme: "dark",
  setTheme: () => {},
  toggleTheme: () => {},
});

/** 取 `prefers-color-scheme: dark` 媒体查询；没有 `window` 或浏览器不支持 `matchMedia` 时返回 null。 */
function prefersDarkMedia(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia("(prefers-color-scheme: dark)");
}

/**
 * 把生效主题写到 `<html>`：class、`data-theme`、`color-scheme` 三处一起改。
 *
 * 与 `app/layout.tsx` 启动脚本的写入集合一致，改动时两处同步。
 */
function applyTheme(resolved: ResolvedTheme) {
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");
  root.setAttribute("data-theme", themeIdFor(resolved));
  root.style.colorScheme = resolved;
}

/**
 * 持有主题选择并注入子树。
 *
 * 挂载时读一次 `localStorage` 接上启动脚本已经生效的主题；`system` 模式下跟随系统偏好变化实时重解析。
 * `setMode` 同时写 `localStorage` 与 DOM，因此切换立即生效且刷新后保持。
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>("dark");
  const [resolved, setResolved] = useState<ResolvedTheme>("dark");

  useEffect(() => {
    // 只认 system/dark/light 三个值，其余（含首次访问）按暗色处理，与启动脚本同一口径。
    const saved = window.localStorage.getItem("mal_theme");
    const initialMode = parseThemeMode(saved);
    const media = prefersDarkMedia();
    const initialResolved = resolveThemeMode(initialMode, media ? media.matches : true);
    setModeState(initialMode);
    setResolved(initialResolved);
    applyTheme(initialResolved);
  }, []);

  // "system" 跟随系统偏好，每次变化都重新解析。
  useEffect(() => {
    if (mode !== "system") return;
    const media = prefersDarkMedia();
    if (!media) return;
    const handleChange = (event: MediaQueryListEvent) => {
      const next = resolveThemeMode("system", event.matches);
      setResolved(next);
      applyTheme(next);
    };
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [mode]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    window.localStorage.setItem("mal_theme", next);
    const media = prefersDarkMedia();
    const nextResolved = resolveThemeMode(next, media ? media.matches : true);
    setResolved(nextResolved);
    applyTheme(nextResolved);
  }, []);

  /** 兼容成员：把 `setTheme` 的调用转成 `setMode`（只接受暗/亮）。 */
  const setTheme = useCallback(
    (next: Theme) => {
      setMode(next);
    },
    [setMode],
  );

  /** 兼容成员：只在暗/亮之间切换，不会切到 `system`。 */
  const toggleTheme = useCallback(() => {
    setMode(resolved === "dark" ? "light" : "dark");
  }, [resolved, setMode]);

  return (
    <ThemeContext.Provider
      value={{
        mode,
        resolved,
        themeId: themeIdFor(resolved),
        setMode,
        theme: resolved,
        setTheme,
        toggleTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

/** 读主题 context；脱离 `ThemeProvider` 时得到默认值（深色，setter 无效）。 */
export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}
