/** 静态首页结构涵盖四个屏幕档位；实际几何和交互由首页浏览器测试核验。 */

import { CreationHomeShell } from "@/components/home/CreationHomeShell";
import { StudioMotionProvider } from "@/components/shell/StudioMotion";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

type Tier = "desktop" | "laptop" | "tablet" | "mobile";

const TIER_ORDER: readonly Tier[] = ["desktop", "laptop", "tablet", "mobile"];

// ---------------------------------------------------------------------------
// 顶替依赖 Next.js 服务端才能跑的 Next.js 模块。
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
// 渲染辅助：把 CreationHomeShell 包进静态渲染所需的 provider。
// 这里不会真的发 fetch —— `renderToStaticMarkup` 期间 react-query 保持
// pending，这对 DOM 结构断言已经足够。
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
        <StudioMotionProvider>
          <CreationHomeShell initialTier={tier} />
        </StudioMotionProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function topbarMarkup(html: string): string {
  return html.match(/<header class="creation-topbar"[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
}

// ---------------------------------------------------------------------------
// DOM semantics by tier. The browser suite verifies the rendered geometry.
describe("D-001 / D-012 — responsive composer and existing actions", () => {
  it("renders the composer frame in the central workspace", () => {
    const html = renderShell();
    // 2026-09-25：输入卡重设计——composer 坐进 Hero 玻璃卡（旧 frame 类已移除），也没有快捷动作。
    expect(html).toContain("creation-empty-composer-card");
    expect(html).toContain('class="generation-composer"');
    expect(html).not.toContain("creation-composer-action");
  });

  it.each(TIER_ORDER)(
    "keeps a usable workspace and the correct navigation control at %s",
    (tier) => {
      const html = renderShell(tier);
      expect(html).toContain('class="generation-composer"');
      const backdrop = html.match(/<div class="studio-atmosphere"[^>]*>[\s\S]*?<\/video>/)?.[0];
      expect(backdrop).toContain('poster="/studio/amber-film.webp?v=orbit"');
      expect(html.slice(html.indexOf('<div class="creation-shell"'))).not.toContain(
        "studio-film-frame",
      );
      expect(topbarMarkup(html).includes('aria-label="Open session history"')).toBe(
        tier === "mobile",
      );
    },
  );

  it("renders the hero title", () => {
    const html = renderShell();
    // 断言的是 i18n key `creationHeroTitle` 在默认语言下的文案。
    expect(html).toContain("Turn stories into moving pictures.");
  });

  it("renders the app name in the top bar", () => {
    const html = renderShell();
    // 断言的是 i18n key `appName` 在默认语言下的文案。
    expect(html).toContain("Muvka");
  });

  it("renders the session rail aside with aria label", () => {
    const html = renderShell();
    // 断言的是 i18n key `creationHomeSessionRail` 在默认语言下的文案。
    expect(html).toContain('aria-label="Creation sessions"');
  });

  it("renders the scope shelf with its heading", () => {
    const html = renderShell();
    // 断言的是 i18n key `creationScopeShelfHeading` 在默认语言下的文案（2026-09-25 起是 "Existing projects"）。
    expect(html).toContain("Existing projects");
  });

  it("renders only existing project cards in the scope shelf", () => {
    const html = renderShell();
    // 项目架移除了私有卡片与次级动作，只剩外壳夹具里的那些项目。
    expect(html).not.toContain('data-scope-card="private"');
    expect(html).not.toContain("creation-scope-secondary");
  });

  it("renders the generation composer in the empty-state card", () => {
    const html = renderShell();
    // composer 位于空状态视图的 .creation-empty-composer-card 内
    expect(html).toContain("creation-empty-composer-card");
  });

  it("renders the top-bar", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-topbar"');
  });
});

// ---------------------------------------------------------------------------
// D-002：Codex 式左栏顺序。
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
    // 断言的是 i18n key `creationHomeNewSession` 在默认语言下的文案。
    expect(html).toContain("New session");
  });

  it("renders the search input inside the rail", () => {
    const html = renderShell();
    // 断言的是 i18n key `creationHomeSearchPlaceholder` 在默认语言下的文案。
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
// D-003：桌面端右上角不放全局控件。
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
// 移动端的 D-003：mobile 允许一个最小顶栏（历史开关 + 标题），
// 但不得携带完整的全局控件集。
// ---------------------------------------------------------------------------

describe("D-003/D-004 — mobile top-bar contract", () => {
  it("mobile top-bar must NOT render the full right-top control set", () => {
    const html = renderShell("mobile");
    // <768 顶栏只有 history 抽屉开关 + 应用名；没有 Settings / 状态 / Projects。
    expect(html).not.toContain('aria-label="Settings"');
    expect(html).not.toContain("creation-topbar-link");
    expect(html).toContain('aria-label="Open session history"');
    expect(topbarMarkup(html)).toContain("Muvka");
  });
});
