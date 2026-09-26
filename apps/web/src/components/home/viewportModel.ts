"use client";

/**
 * 创作首页的视口档位模型：断点值、左栏/检查器形态、三抽屉互斥与 SSR 安全的档位 hook。
 *
 * 数据通道：`creationHome.css` 的媒体查询负责像素布局，本模块负责随档位变的渲染决策（抽屉开关、aria 状态、
 * 互斥）。两者是仅有的两个 owner，组件不得自己拿 `window.innerWidth` 再推一遍断点。
 * 边界：不产出像素尺寸，也不改 DOM。
 * 历史：2026-09-12 修正——左栏在各非手机档都保留完整会话列表（desktop 248px，laptop/tablet 232px，
 * <768 变抽屉），不存在 72px 图标栏；资产检查器改为各档都是覆盖式滑出（默认折叠），
 * `resolveInspectorMode` 不再返回 `persistent`。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-011 精确页面编排）
 */

import { useEffect, useState } from "react";

/** 四档视口；断点取值见 `VIEWPORT_TIERS`。 */
export type ViewportTier = "desktop" | "laptop" | "tablet" | "mobile";

/** 各档位的闭区间下界（px），必须与 `creationHome.css` 的媒体查询逐字一致。 */
export const VIEWPORT_TIERS = {
  desktop: 1440,
  laptop: 1024,
  tablet: 768,
} as const;

/** 按宽度定档：`>=1440` desktop、`>=1024` laptop、`>=768` tablet，其余 mobile。 */
export function resolveViewportTier(width: number): ViewportTier {
  if (width >= VIEWPORT_TIERS.desktop) return "desktop";
  if (width >= VIEWPORT_TIERS.laptop) return "laptop";
  if (width >= VIEWPORT_TIERS.tablet) return "tablet";
  return "mobile";
}

/** 左栏形态；`drawer` 只在手机档（<768）出现。 */
export type RailMode = "persistent" | "drawer";

/**
 * D-011 第 4 行：<768 没有常驻左栏，只有抽屉；768 起完整会话列表常驻。
 */
export function resolveRailMode(tier: ViewportTier): RailMode {
  return tier === "mobile" ? "drawer" : "persistent";
}

/** 资产检查器形态；当前只用到 `overlay`。 */
export type InspectorMode = "persistent" | "overlay";

/**
 * 2026-09-12 起资产检查器各档位都是覆盖式滑出（360px，默认折叠），输入区不再被挤压。
 *
 * 返回值与档位无关（形参因此未使用），调用点按原签名调用即可。
 */
export function resolveInspectorMode(_tier: ViewportTier): InspectorMode {
  return "overlay";
}

/** 顶栏要不要给历史抽屉入口；只有手机档需要。 */
export function hasRailToggle(tier: ViewportTier): boolean {
  return tier === "mobile";
}

// ── 抽屉互斥 ─────────────────────────────────────────────────────────────────

/** 手机档（<768）上三个互斥的抽屉面板。 */
export type DrawerId = "history" | "assets" | "account";

/** 三个抽屉的开合状态；只能经 `resolveExclusiveDrawer` / `closeAllDrawers` 改写。 */
export type DrawerState = {
  historyOpen: boolean;
  assetsOpen: boolean;
  accountOpen: boolean;
};

/**
 * 打开或关闭一个抽屉。打开任一个会关掉另外两个（D-004 的互斥）；始终返回新对象。
 */
export function resolveExclusiveDrawer(
  state: DrawerState,
  drawer: DrawerId,
  open: boolean,
): DrawerState {
  if (!open) {
    const key =
      drawer === "history" ? "historyOpen" : drawer === "assets" ? "assetsOpen" : "accountOpen";
    return { ...state, [key]: false };
  }
  return {
    historyOpen: drawer === "history",
    assetsOpen: drawer === "assets",
    accountOpen: drawer === "account",
  };
}

/** 关掉所有抽屉；Escape 键与放大回桌面档时用。 */
export function closeAllDrawers(): DrawerState {
  return { historyOpen: false, assetsOpen: false, accountOpen: false };
}

/**
 * SSR/静态渲染安全的档位 hook。首帧恒为 `initialTier`（缺省 desktop），让 `renderToStaticMarkup`
 * 的输出与服务端 HTML 可复现；effect 在 hydration 之后才对齐真实视口，并跟随 resize。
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
