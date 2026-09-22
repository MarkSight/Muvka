/**
 * T-E01-F01-001 先锁首页规范与中央 geometry 红测
 *
 * DOM contract parity test for the creation home page.
 *
 * Design document: docs/designs/2026-09-13-首页规范与owner回归.md
 *
 * Purpose:
 *   Lock the CURRENT behavior as a failing baseline. After the full
 *   refactoring (D-001 through D-016), ALL assertions in this file must
 *   pass. Until then, the D-003 family must FAIL because the right-top
 *   still hosts global controls (Settings / connection status / Projects).
 *
 * D-001: Central composer position frozen (bbox deviation ≤ 2px desktop/tablet).
 * D-002: Codex-style left sidebar: brand → new session → search → history → status → account.
 * D-003: No global controls (settings/user/status) in desktop right-top.
 * D-012: Current functionality must be preserved.
 * D-015: Failing parity tests lock the known divergence before implementation.
 *
 * 4-tier composer bbox fixture: desktop ≥1440 / laptop ≥1024 / tablet ≥768 / mobile <768.
 */

import { CreationHomeShell } from "@/components/home/CreationHomeShell";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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

function renderShell(tier: "desktop" | "laptop" | "tablet" | "mobile" = "desktop"): string {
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
  return html.match(/<header class="creation-topbar">[\s\S]*?<\/header>/)?.[0] ?? "";
}

// ---------------------------------------------------------------------------
// D-001 / D-012: Central composer geometry (placeholder for golden bbox).
//
// These tests PASS on the current code and record the baseline positions.
// After full refactoring the bbox assertions (commented out) must be
// activated with measured golden values.
// ---------------------------------------------------------------------------

describe("D-001 / D-012 — frozen central composer & current-function checklist", () => {
  it("renders the composer frame in the central workspace", () => {
    const html = renderShell();
    expect(html).toContain("creation-composer-frame");
    // 资产库面板移除后玻璃卡上的快捷入口区不再渲染。
    expect(html).not.toContain("creation-composer-actions");
    // After the refactoring, a window.getBoundingClientRect() test
    // should assert the golden bbox per tier:
    //   desktop (≥1440):  { x, y, width, height }  偏差 ≤ 2px
    //   laptop  (≥1024):  { x, y, width, height }  偏差 ≤ 2px
    //   tablet  (≥768):   { x, y, width, height }  偏差 ≤ 2px
    //   mobile  (<768):   { x, y, width, height }  偏差 ≤ 4px
    //
    // Golden values (to be recorded from browser baseline screenshots):
    //   desktop: { /* … */ }
    //   laptop:  { /* … */ }
    //   tablet:  { /* … */ }
    //   mobile:  { /* … */ }
  });

  it("renders the hero title", () => {
    const html = renderShell();
    // creationHeroTitle = "Imagine it. Create it."
    expect(html).toContain("Imagine it. Create it.");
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
    // creationScopeShelfHeading = "Where should this creation live?"
    expect(html).toContain("Where should this creation live?");
  });

  it("renders the private scope card", () => {
    const html = renderShell();
    expect(html).toContain('data-scope-card="private"');
    // creationScopePrivateCard = "Private creation"
    expect(html).toContain("Private creation");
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
// Current state: the rail (sidebar) renders a <aside class="creation-rail">
// with CreationSessionRail inside, but there is no brand section at the top
// and no status/account section at the bottom. After refactoring the sidebar
// must expose: brand → new session → search → history → status → account.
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

  // The following assertions expect a brand / status / account section that
  // does not yet exist in the current rail. They will FAIL once the D-002
  // assertions are written — currently the rail has no brand logo and no
  // bottom status/account dock. We mark them as known failures.

  it("[KNOWN-FAILURE] rail has a brand section at the top", () => {
    const html = renderShell();
    // Currently there is no brand/logo element; the top bar has "MarkArtLand".
    // After D-002, a brand element must appear inside the left sidebar.
    expect(html).toContain("sidebar-brand");
    // The test above fails because no element matches currently.
    // TODO: replace with actual brand data-testid after refactoring.
  });

  it("[KNOWN-FAILURE] rail has connection status at the bottom", () => {
    const html = renderShell();
    // After D-002, ConnectionStatusLight should be rendered inside the
    // rail (bottom section), not in the right-top. Currently it is not.
    expect(html).toContain("sidebar-status");
  });

  it("[KNOWN-FAILURE] rail has account section at the bottom", () => {
    const html = renderShell();
    // After D-002, an account dock with user name/role/menu must appear
    // at the bottom of the sidebar. Currently there is none.
    expect(html).toContain("sidebar-account");
  });
});

// ---------------------------------------------------------------------------
// D-003: No global controls in desktop right-top.
//
// These assertions MUST FAIL on the CURRENT code because Settings,
// ConnectionStatusLight, and the Projects link ARE in the topbar right
// side. After D-003 is implemented they should PASS.
//
// Current right-top (inside header.creation-topbar > div.ml-auto):
//   1. ConnectionStatusLight — provider status dots ("Not configured")
//   2. <Link href="/projects">Projects</Link>
//   3. <button aria-label="Settings"><Settings size={17} /></button>
// (The former "Open assets" inspector toggle was removed with the asset
//  library panel — see CreationHomeShell.)
// ---------------------------------------------------------------------------

describe("D-003 — no global controls in desktop right-top [KNOWN-FAILURES]", () => {
  it("desktop right-top must NOT contain settings icon [will FAIL until D-003]", () => {
    const html = renderShell("desktop");
    // Currently the Settings button IS rendered with aria-label="Settings".
    // After D-003 the settings trigger moves into the left sidebar's account
    // menu and must NOT appear in the topbar.
    expect(html).not.toContain('aria-label="Settings"');
  });

  it("desktop right-top must NOT contain connection status 'Not configured' [will FAIL until D-003]", () => {
    const html = renderShell("desktop");
    // Currently ConnectionStatusLight IS in the topbar and, during the
    // loading/pending state of the connections query, renders each provider
    // name followed by "Not configured" (t.notConfigured).
    // After D-003 the status indicator moves to the left sidebar bottom.
    expect(topbarMarkup(html)).not.toContain("Not configured");
  });

  it("desktop right-top must NOT contain connection status labels [will FAIL until D-003]", () => {
    const html = renderShell("desktop");
    // The connection status renders model-kind labels (Text / Image / Video /
    // Voice). They currently appear in the topbar and must move to the sidebar.
    // Use the first entry "Text" with its title attribute pattern.
    expect(topbarMarkup(html)).not.toContain('title="Text: Not configured"');
  });

  it("desktop right-top must NOT contain Projects top-bar link [will FAIL until D-003]", () => {
    const html = renderShell("desktop");
    // The class "creation-topbar-link" only appears on the Projects <a> tag
    // inside the topbar's right section. After D-003, project entry moves
    // to the left sidebar navigation.
    expect(html).not.toContain("creation-topbar-link");
  });
});

// ---------------------------------------------------------------------------
// D-003 on mobile: mobile is allowed a minimal top-bar, so different rules
// apply. The current code does NOT distinguish mobile right-top, so these
// tests also fail — but they serve as a reminder to implement the mobile
// contract.
// ---------------------------------------------------------------------------

describe("D-003/D-004 — mobile top-bar contract [KNOWN-FAILURES]", () => {
  it("mobile top-bar must NOT render the full right-top control set", () => {
    const html = renderShell("mobile");
    // On mobile (<768) the top-bar should be minimal (menu, brand,
    // current-context action).  Currently the same top-bar is rendered
    // at every tier, so settings etc. appear on mobile too.
    expect(html).not.toContain('aria-label="Settings"');
  });
});
