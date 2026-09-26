/**
 * T-E01-F01-001 先锁首页规范与中央 geometry；T-E05-F03-023 按落地现状收口。
 *
 * DOM contract parity test for the creation home page.
 *
 * Design document: docs/designs/2026-09-13-首页规范与owner回归.md
 *
 * Purpose:
 *   D-001…D-016 已全部实施（T001–T022 的 owner 测试 + T-E05-F02-022 的四档浏览器
 *   矩阵），本文件因此**不再是失败基线**：每条断言都描述已落地的契约，红灯代表
 *   回归而不是“待实施”。历史遗留的 `[KNOWN-FAILURE]` / “will FAIL until D-003”
 *   标题与落地现状脱节，已按实测行为改写（F-020 收口，2026-09-22）。
 *
 * D-001: Central composer position frozen (bbox deviation ≤ 2px desktop/laptop/tablet,
 *        ≤ 4px mobile) — golden 见下方 `COMPOSER_GOLDEN`（T022 实测）。
 * D-002: Codex-style left sidebar: brand → new session → search → history → status → account.
 * D-003: No global controls (settings/user/status) in desktop right-top.
 * D-012: Current functionality must be preserved.
 * D-015: Failing parity tests lock the known divergence before implementation.
 *
 * 4-tier composer bbox fixture: desktop ≥1440 / laptop ≥1024 / tablet ≥768 / mobile <768.
 */

import { readFileSync } from "node:fs";
import { CreationHomeShell } from "@/components/home/CreationHomeShell";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

type Tier = "desktop" | "laptop" | "tablet" | "mobile";

const TIER_ORDER: readonly Tier[] = ["desktop", "laptop", "tablet", "mobile"];

// ---------------------------------------------------------------------------
// Mock Next.js modules that depend on a running Next.js server.
// ---------------------------------------------------------------------------

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/link", async () => {
  const { createElement, forwardRef } = await import("react");
  return {
    default: forwardRef<HTMLAnchorElement, Record<string, unknown>>(
      ({ children, href, className, title, ...props }, ref) =>
        createElement("a", { ref, href, className, title, ...props }, children as React.ReactNode),
    ),
  };
});

// ---------------------------------------------------------------------------
// Render helper: wraps CreationHomeShell in the providers it needs for
// static rendering. No fetch actually fires – react-query stays pending
// during renderToStaticMarkup, which is enough for DOM structure checks.
// ---------------------------------------------------------------------------

function renderShell(tier: Tier = "desktop"): string {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });

  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell initialTier={tier} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function topbarMarkup(html: string): string {
  return html.match(/<header class="creation-topbar"[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
}

// ---------------------------------------------------------------------------
// D-001 golden bbox（F-013 收口，2026-09-22）
//
// 真值来源：T-E05-F02-022 的四档真实浏览器矩阵（`homeCreation.e2e.test.tsx`
// 的 `COMPOSER_GOLDEN`）——对迁移前基线 PNG 逐像素扫描 + `getBoundingClientRect()`
// 独立测量后一致，逐边偏差 ≤0.63px。laptop/tablet 的 y 带小数（基线 PNG 只能
// 量到整数行，e2e 表里写作 316/299），容差 2px 覆盖该取整差。
//
// 本文件跑在 jsdom（`renderToStaticMarkup`，无 layout），所以这里锁的是
// “四档视口 + `creationHome.css` 几何 owner → golden 外框”的推导契约：把 golden
// 数值与 CSS 里实际声明的 rail 轨道宽度、`.creation-workspace-empty-main` 的
// 1040px 上限与 16px 水平内边距对账。任一几何 owner 被改动（例如 tablet 断点
// 回到 `minmax(560px, 1fr)`、rail 从 248 变 232）都会在这里红，无需浏览器。
//
// 20260925 修订：卡片上限 880→1040（desktop x 420→340、width 848→1008，由
// `deriveComposerFrame` 同一公式重推）；高度是内容驱动——提示词输入框
// 有效高度 80（rows=3 的 scrollHeight）→ 140（min-height 140，rows=5）后
// 四档各 +60px（196→256、214→274），msedge 实测逐档吻合。
// ---------------------------------------------------------------------------

type ComposerBox = { x: number; y: number; width: number; height: number };

/** D-001 golden：`.creation-empty-composer-card` 外框（px，视口左上角为原点）。 */
const COMPOSER_GOLDEN: Record<Tier, ComposerBox> = {
  desktop: { x: 340, y: 320, width: 1008, height: 256 },
  laptop: { x: 248, y: 315.5, width: 760, height: 256 },
  tablet: { x: 248, y: 299.4, width: 504, height: 256 },
  mobile: { x: 16, y: 271, width: 343, height: 274 },
};

/** D-001 容差（px）：桌面三档 2px、mobile 4px。 */
const COMPOSER_TOLERANCE: Record<Tier, number> = {
  desktop: 2,
  laptop: 2,
  tablet: 2,
  mobile: 4,
};

/**
 * 浏览器矩阵的四档视口与常驻 rail 宽度（镜像 e2e `TIERS`；<768 rail 是固定定位
 * 抽屉，不占网格轨道，故 mobile 为 0）。
 */
const COMPOSER_VIEWPORT: Record<Tier, { width: number; rail: number }> = {
  desktop: { width: 1440, rail: 248 },
  laptop: { width: 1024, rail: 232 },
  tablet: { width: 768, rail: 232 },
  mobile: { width: 375, rail: 0 },
};

const cssSource = readFileSync(
  new URL("../components/home/creationHome.css", import.meta.url),
  "utf8",
);

/** 每档断点的 media query（与 `viewportModel.VIEWPORT_TIERS` 同源）。 */
const TIER_MEDIA_QUERY: Record<Tier, string> = {
  desktop: "@media (min-width: 1440px)",
  laptop: "@media (min-width: 1024px) and (max-width: 1439.98px)",
  tablet: "@media (min-width: 768px) and (max-width: 1023.98px)",
  mobile: "@media (max-width: 767.98px)",
};

/** 取某条 media query 下包含 `needle` 的块（同一 query 可能在多个小节出现）。 */
function mediaBlock(query: string, needle: string): string {
  let from = 0;
  for (;;) {
    const start = cssSource.indexOf(query, from);
    expect(start, `creationHome.css 缺少 ${query}`).toBeGreaterThanOrEqual(0);
    const rest = cssSource.slice(start + query.length);
    const next = rest.indexOf("@media");
    const block = next < 0 ? rest : rest.slice(0, next);
    if (block.includes(needle)) return block;
    from = start + query.length;
  }
}

/** 读 shell 布局断点里的 rail 轨道宽度（只有该断点写 `<rail>px minmax(...)`）。 */
function cssShellRailTrack(query: string): number {
  let from = 0;
  for (;;) {
    const start = cssSource.indexOf(query, from);
    expect(start, `creationHome.css 缺少 ${query}`).toBeGreaterThanOrEqual(0);
    const rest = cssSource.slice(start + query.length);
    const next = rest.indexOf("@media");
    const block = next < 0 ? rest : rest.slice(0, next);
    const rail = block.match(
      /\.creation-shell\s*\{[^}]*grid-template-columns:\s*(\d+(?:\.\d+)?)px minmax\(/s,
    )?.[1];
    if (rail) return Number(rail);
    from = start + query.length;
  }
}

/** `.creation-workspace-empty-main` 的宽度上限与水平内边距（golden 的两个 CSS owner）。 */
function emptyMainMetrics(): { maxWidth: number; gutter: number } {
  const block = cssSource.match(/\.creation-workspace-empty-main\s*\{([^}]*)\}/s)?.[1] ?? "";
  const maxWidth = block.match(/max-width:\s*(\d+(?:\.\d+)?)px/)?.[1];
  const shorthand = block.match(/padding:\s*([^;]+);/)?.[1]?.trim() ?? "";
  // `padding: clamp(40px, 12vh, 120px) 16px 48px` → 先抹掉带空格的函数实参
  // （clamp/calc/var），再按空白切分；`<top> <horizontal> <bottom>` 的第 2 个是水平值。
  const tokens = shorthand
    .replace(/[a-z-]+\([^)]*\)/gi, "fn")
    .split(/\s+/)
    .filter(Boolean);
  const horizontal = tokens.length >= 3 ? tokens[1] : tokens[0];
  const gutter = horizontal?.match(/(\d+(?:\.\d+)?)px/)?.[1];
  expect(maxWidth, "creationHome.css 缺少 .creation-workspace-empty-main max-width").toBeDefined();
  expect(gutter, "creationHome.css 缺少 .creation-workspace-empty-main 水平内边距").toBeDefined();
  return { maxWidth: Number(maxWidth), gutter: Number(gutter) };
}

/** 由 CSS 几何 owner 推导 golden 的 x/width（高度是内容驱动，不在此推导）。 */
function deriveComposerFrame(tier: Tier): { x: number; width: number } {
  const { width: viewport, rail } = COMPOSER_VIEWPORT[tier];
  const { maxWidth, gutter } = emptyMainMetrics();
  const center = viewport - rail;
  const main = Math.min(maxWidth, center);
  return { x: rail + (center - main) / 2 + gutter, width: main - gutter * 2 };
}

// ---------------------------------------------------------------------------
// D-001 / D-012: Central composer geometry — golden bbox 已落地，不再是占位。
// ---------------------------------------------------------------------------

describe("D-001 / D-012 — frozen central composer & current-function checklist", () => {
  it("renders the composer frame in the central workspace", () => {
    const html = renderShell();
    // 20260925: 输入卡重设计 — composer 坐进 Hero 玻璃卡（旧 frame 类已移除）
    // + no quick actions.
    expect(html).toContain("creation-empty-composer-card");
    expect(html).toContain('class="generation-composer"');
    expect(html).not.toContain("creation-composer-action");
  });

  it("keeps the golden tolerance: 2px on desktop/laptop/tablet, 4px on mobile", () => {
    expect(COMPOSER_TOLERANCE).toEqual({ desktop: 2, laptop: 2, tablet: 2, mobile: 4 });
  });

  it("keeps the CSS rail tracks equal to the browser-matrix rail widths", () => {
    for (const tier of ["desktop", "laptop", "tablet"] as const) {
      expect
        .soft(
          cssShellRailTrack(TIER_MEDIA_QUERY[tier]),
          `D-001 ${tier}: creationHome.css rail 轨道`,
        )
        .toBe(COMPOSER_VIEWPORT[tier].rail);
    }
    // mobile（<768）：左栏是 `position: fixed` 抽屉，离开网格流，不占任何轨道。
    expect(COMPOSER_VIEWPORT.mobile.rail).toBe(0);
    expect(mediaBlock(TIER_MEDIA_QUERY.mobile, ".creation-rail")).toMatch(
      /\.creation-rail\s*\{[^}]*position:\s*fixed;/s,
    );
  });

  it("derives the golden composer x/width from the CSS geometry owners", () => {
    // creationHome.css：empty-main = min(1040, centre)，水平内边距 16px；
    // x = rail + (centre - empty-main)/2 + gutter，width = empty-main − 2·gutter。
    for (const tier of TIER_ORDER) {
      const derived = deriveComposerFrame(tier);
      const golden = COMPOSER_GOLDEN[tier];
      const tolerance = COMPOSER_TOLERANCE[tier];
      expect
        .soft(
          Math.abs(derived.x - golden.x),
          `D-001 ${tier}.x: CSS 推导 ${derived.x} vs golden ${golden.x} (tol ${tolerance}px)`,
        )
        .toBeLessThanOrEqual(tolerance);
      expect
        .soft(
          Math.abs(derived.width - golden.width),
          `D-001 ${tier}.width: CSS 推导 ${derived.width} vs golden ${golden.width} (tol ${tolerance}px)`,
        )
        .toBeLessThanOrEqual(tolerance);
    }
  });

  it("keeps the card height content-driven: 256px on all persistent-rail tiers, taller on mobile", () => {
    // T022 实测：D-014 的 tablet 修复只改宽度，高度在三档常驻 rail 下恒等；
    // 375px 下 composer 折行才更高。20260925：输入框有效高度 80→140 后
    // 内容高度 196→256（mobile 214→274，msedge 实测）。
    expect(COMPOSER_GOLDEN.desktop.height).toBe(256);
    expect(COMPOSER_GOLDEN.laptop.height).toBe(COMPOSER_GOLDEN.desktop.height);
    expect(COMPOSER_GOLDEN.tablet.height).toBe(COMPOSER_GOLDEN.desktop.height);
    expect(COMPOSER_GOLDEN.mobile.height).toBeGreaterThan(COMPOSER_GOLDEN.desktop.height);
  });

  it("renders the hero title", () => {
    const html = renderShell();
    // creationHeroTitle = "Turn stories into moving pictures."
    expect(html).toContain("Turn stories into moving pictures.");
  });

  it("renders the app name in the top bar", () => {
    const html = renderShell();
    // appName = "MarkArtLand"
    expect(html).toContain("MarkArtLand");
  });

  it("renders the session rail aside with aria label", () => {
    const html = renderShell();
    // creationHomeSessionRail = "Creation sessions"
    expect(html).toContain('aria-label="Creation sessions"');
  });

  it("renders the scope shelf with its heading", () => {
    const html = renderShell();
    // creationScopeShelfHeading = "Existing projects"
    expect(html).toContain("Existing projects");
  });

  it("renders only existing project cards in the scope shelf", () => {
    const html = renderShell();
    // The private card and the secondary actions were removed from the shelf;
    // the shell's fixture projects are what remain.
    expect(html).not.toContain('data-scope-card="private"');
    expect(html).not.toContain("creation-scope-secondary");
  });

  it("renders the generation composer in the empty-state card", () => {
    const html = renderShell();
    // The composer is inside .creation-empty-composer-card in the empty view
    expect(html).toContain("creation-empty-composer-card");
  });

  it("renders the top-bar", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-topbar"');
  });
});

// ---------------------------------------------------------------------------
// D-002: Codex-style left sidebar ordering.
//
// 已落地（F-020 收口，2026-09-22）：`AppSidebar` 在 `<aside class="creation-rail">`
// 内按 brand → primary action → search → navigation → status → account 顺序渲染，
// 六个槽位各自带 `data-testid="sidebar-*"`。以下断言锁这个顺序与槽位存在性。
// ---------------------------------------------------------------------------

describe("D-002 — left sidebar order", () => {
  it("renders the rail aside element", () => {
    const html = renderShell();
    expect(html).toContain('data-testid="app-sidebar"');
    expect(html).toContain("creation-rail");
  });

  it("renders the new-session button inside the rail", () => {
    const html = renderShell();
    // creationHomeNewSession = "New session"
    expect(html).toContain("New session");
  });

  it("renders the search input inside the rail", () => {
    const html = renderShell();
    // creationHomeSearchPlaceholder = "Search sessions"
    expect(html).toContain('placeholder="Search sessions"');
  });

  it("renders the six rail slots in the brand→account order", () => {
    const html = renderShell();
    const slots = [...html.matchAll(/data-testid="(sidebar-[a-z-]+)"/g)].map((m) => m[1]);
    expect(slots).toEqual([
      "sidebar-brand",
      "sidebar-primary-action",
      "sidebar-search",
      "sidebar-navigation",
      "sidebar-status",
      "sidebar-account",
    ]);
  });

  it("renders the brand section at the top of the rail", () => {
    const html = renderShell();
    // AppSidebar:58 — brand 槽位承载应用名与 Projects 入口。
    expect(html).toContain('data-testid="sidebar-brand"');
  });

  it("renders the connection status inside the rail bottom", () => {
    const html = renderShell();
    // AppSidebar:78 — ConnectionStatusLight 由左栏底部槽位承载，不在右上角。
    expect(html).toContain('data-testid="sidebar-status"');
  });

  it("renders the account section at the bottom of the rail", () => {
    const html = renderShell();
    // AppSidebar:83 — AccountDock（用户名/角色/Settings/Sign out）在左栏底部。
    expect(html).toContain('data-testid="sidebar-account"');
  });
});

// ---------------------------------------------------------------------------
// D-003: No global controls in desktop right-top.
//
// 已落地（F-020 收口，2026-09-22）：desktop 的 `header.creation-topbar` 只剩
// 应用名 `.creation-topbar-title`；Settings 触发器在左栏账户面板（AccountDock）、
// 连接状态在 `sidebar-status`、Projects 入口在 `sidebar-brand`。
// （旧的 "Open assets" inspector 切换随资产库面板一并移除。）
// ---------------------------------------------------------------------------

describe("D-003 — no global controls in desktop right-top", () => {
  it("desktop right-top must NOT contain settings icon", () => {
    const html = renderShell("desktop");
    // Settings 触发器在左栏账户面板内（AccountDock 的 role=menu），不在顶栏。
    expect(html).not.toContain('aria-label="Settings"');
    expect(html).toContain("sidebar-account");
  });

  it("desktop right-top must NOT contain connection status 'Not configured'", () => {
    const html = renderShell("desktop");
    // 顶栏必须真实存在（否则负向断言会空过），且状态不落在顶栏里。
    const topbar = topbarMarkup(html);
    expect(topbar).not.toBe("");
    expect(topbar).not.toContain("Not configured");
    expect(html).toContain("sidebar-status");
  });

  it("desktop right-top must NOT contain connection status labels", () => {
    const html = renderShell("desktop");
    // 连接状态渲染 model-kind 标签（Text / Image / Video / Voice），现在只在
    // 左栏 `sidebar-status` 内出现，顶栏里不得存在。
    const topbar = topbarMarkup(html);
    expect(topbar).not.toBe("");
    expect(topbar).not.toContain('title="Text: Not configured"');
    // 状态灯是 `title="<kind>: <state>"` 的 flex-wrap 行；顶栏里不得有它的容器。
    expect(topbar).not.toContain("flex flex-wrap items-center gap-2");
    expect(html).toContain("sidebar-status");
  });

  it("desktop right-top must NOT contain Projects top-bar link", () => {
    const html = renderShell("desktop");
    // "creation-topbar-link" 是顶栏 Projects <a> 的类名；D-003 后项目入口只在
    // 左栏 sidebar-brand 里（`<Link href="/projects">`）。
    expect(html).not.toContain("creation-topbar-link");
    expect(html).toContain('data-testid="sidebar-brand"');
  });
});

// ---------------------------------------------------------------------------
// D-003 on mobile: mobile is allowed a minimal top-bar (history toggle + title),
// and it must not carry the full global control set.
// ---------------------------------------------------------------------------

describe("D-003/D-004 — mobile top-bar contract", () => {
  it("mobile top-bar must NOT render the full right-top control set", () => {
    const html = renderShell("mobile");
    // <768 顶栏只有 history 抽屉开关 + 应用名；没有 Settings / 状态 / Projects。
    expect(html).not.toContain('aria-label="Settings"');
    expect(html).not.toContain("creation-topbar-link");
    expect(html).toContain('aria-label="Open session history"');
    expect(topbarMarkup(html)).toContain("MarkArtLand");
  });
});
