"use client";

import { useEffect, useState } from "react";

/**
 * Viewport tier model for the creation home shell (首页会话式生成与项目选择
 * D-011, T-E06-F01-031; 20260912 修正：左栏沿用 D-011 原四档常驻几何).
 *
 * The four-tier layout table has exactly two owners: `creationHome.css` owns
 * the pixel layout via media queries, and this model owns the tier-driven
 * render decisions (drawer toggles, aria state, mutual exclusion). Components
 * must not re-derive breakpoints from `window.innerWidth` on their own.
 *
 * 20260912 最终修正：the session rail keeps the complete session list at every
 * non-mobile tier (248px on desktop, 232px on laptop/tablet; drawer below 768).
 * There is no 72px icon-only rail. Only the asset
 * inspector changed: it is an overlay slide-over at every tier now (default
 * collapsed), so `resolveInspectorMode` no longer returns "persistent".
 */

export type ViewportTier = "desktop" | "laptop" | "tablet" | "mobile";

/** Inclusive lower bounds per tier — must mirror the media queries in creationHome.css. */
export const VIEWPORT_TIERS = {
  desktop: 1440,
  laptop: 1024,
  tablet: 768,
} as const;

export function resolveViewportTier(width: number): ViewportTier {
  if (width >= VIEWPORT_TIERS.desktop) return "desktop";
  if (width >= VIEWPORT_TIERS.laptop) return "laptop";
  if (width >= VIEWPORT_TIERS.tablet) return "tablet";
  return "mobile";
}

export type RailMode = "persistent" | "drawer";

/**
 * D-011 row 4: below 768 there is no persistent rail — it only exists as a
 * drawer. From 768 upward the complete session-list rail stays persistent.
 */
export function resolveRailMode(tier: ViewportTier): RailMode {
  return tier === "mobile" ? "drawer" : "persistent";
}

export type InspectorMode = "persistent" | "overlay";

/**
 * 20260912: the asset inspector is an overlay slide-over (360px, default
 * collapsed) at every tier so the composer is never squeezed.
 */
export function resolveInspectorMode(_tier: ViewportTier): InspectorMode {
  return "overlay";
}

/** Whether the top bar must offer a history-drawer toggle (mobile only). */
export function hasRailToggle(tier: ViewportTier): boolean {
  return tier === "mobile";
}

// ── Drawer mutual exclusion ──────────────────────────────────────────────

/** The three exclusive drawer panels on mobile (<768). */
export type DrawerId = "history" | "assets" | "account";

export type DrawerState = {
  historyOpen: boolean;
  assetsOpen: boolean;
  accountOpen: boolean;
};

/**
 * Open or close a drawer. Opening one drawer closes the other two
 * (mutual exclusion per D-004). Returns a new DrawerState object.
 *
 * @example
 *   resolveExclusiveDrawer(state, "assets", true)
 *   // => { historyOpen: false, assetsOpen: true, accountOpen: false }
 */
export function resolveExclusiveDrawer(
  state: DrawerState,
  drawer: DrawerId,
  open: boolean,
): DrawerState {
  if (!open) {
    const key =
      drawer === "history"
        ? "historyOpen"
        : drawer === "assets"
          ? "assetsOpen"
          : "accountOpen";
    return { ...state, [key]: false };
  }
  return {
    historyOpen: drawer === "history",
    assetsOpen: drawer === "assets",
    accountOpen: drawer === "account",
  };
}

/** Close every drawer — used on Escape keydown and resize-to-desktop. */
export function closeAllDrawers(): DrawerState {
  return { historyOpen: false, assetsOpen: false, accountOpen: false };
}

/**
 * SSR/static-render safe tier hook. The first render always claims
 * `initialTier` (default "desktop") so `renderToStaticMarkup` output and the
 * server HTML stay deterministic; the effect reconciles to the real viewport
 * after hydration and tracks resizes.
 */
export function useViewportTier(initialTier: ViewportTier = "desktop"): ViewportTier {
  const [tier, setTier] = useState<ViewportTier>(initialTier);

  useEffect(() => {
    const sync = () => setTier(resolveViewportTier(window.innerWidth));
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  return tier;
}
