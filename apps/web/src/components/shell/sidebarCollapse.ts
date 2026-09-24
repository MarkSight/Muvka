"use client";

/**
 * Sidebar collapse — ONE owner for every AppSidebar host (创作首页、项目列表、
 * 项目工作区). 2026-09-24.
 *
 * The sidebar has two widths: the full list and a single icon column. The
 * decision is:
 *   - viewport < 768 px: never collapsed (the host shows it as a drawer);
 *   - otherwise the viewer's preference: "collapsed" / "expanded", or "auto"
 *     (the default) which collapses below AUTO_COLLAPSE_BELOW so the canvas
 *     keeps its room on laptops.
 * A manual toggle stores an explicit preference, except when it lands on what
 * "auto" would pick anyway — then it returns to "auto", so resizing keeps
 * working as expected. The preference lives in localStorage (a per-viewer
 * convenience; every read/write is guarded) and in a module store so the host
 * grid and the sidebar render from the same value.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

export type SidebarPreference = "auto" | "collapsed" | "expanded";

export const AUTO_COLLAPSE_BELOW = 1280;
export const DRAWER_BELOW = 768;
export const SIDEBAR_PREFERENCE_KEY = "mal.sidebar.preference";

export function resolveSidebarCollapsed(
  preference: SidebarPreference,
  viewportWidth: number,
): boolean {
  if (viewportWidth < DRAWER_BELOW) return false;
  if (preference === "collapsed") return true;
  if (preference === "expanded") return false;
  return viewportWidth < AUTO_COLLAPSE_BELOW;
}

/** Preference after a manual toggle from the current state. */
export function toggledSidebarPreference(
  collapsed: boolean,
  viewportWidth: number,
): SidebarPreference {
  const wanted = !collapsed;
  if (resolveSidebarCollapsed("auto", viewportWidth) === wanted) return "auto";
  return wanted ? "collapsed" : "expanded";
}

function readPreference(): SidebarPreference {
  try {
    const stored = window.localStorage.getItem(SIDEBAR_PREFERENCE_KEY);
    return stored === "collapsed" || stored === "expanded" ? stored : "auto";
  } catch {
    return "auto";
  }
}

let preference: SidebarPreference | null = null;
const listeners = new Set<() => void>();

function currentPreference(): SidebarPreference {
  if (preference === null) preference = typeof window === "undefined" ? "auto" : readPreference();
  return preference;
}

export function setSidebarPreference(next: SidebarPreference): void {
  preference = next;
  try {
    if (next === "auto") window.localStorage.removeItem(SIDEBAR_PREFERENCE_KEY);
    else window.localStorage.setItem(SIDEBAR_PREFERENCE_KEY, next);
  } catch {
    // Storage may be unavailable (private window) — the in-memory value still applies.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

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

export interface SidebarCollapseState {
  collapsed: boolean;
  toggle: () => void;
  /** Expand (e.g. a collapsed search icon was pressed). */
  expand: () => void;
}

/**
 * `initialWidth` renders before measurement (SSR / static tests): the wide
 * default keeps the full sidebar, matching the pre-collapse markup.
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

/** What slot content reads to render its compact form. */
export const SidebarCollapseContext = createContext<SidebarCollapseState>({
  collapsed: false,
  toggle: () => {},
  expand: () => {},
});

export function useSidebarSlot(): SidebarCollapseState {
  return useContext(SidebarCollapseContext);
}
