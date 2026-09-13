import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationHomeShell } from "./CreationHomeShell";

// Plain react-dom/server rendering has no Next.js app router context; mirror
// the static <a>/<router> stubs used by the app-router page tests.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    title,
  }: {
    href: string;
    children: React.ReactNode;
    title?: string;
  }) => React.createElement("a", { href, title }, children),
}));

/* D-011：四档布局的 DOM/aria 状态与项目入口可达；CSS 断点 tripwire。
 * 20260912 重设计：左栏常驻几何不变，检查器全档 overlay，composer 玻璃卡
 * frame（上传/引用快捷按钮）接线。 */

const cssSource = readFileSync(new URL("./creationHome.css", import.meta.url), "utf8");

function renderShell(initialTier?: "desktop" | "laptop" | "tablet" | "mobile"): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <CreationHomeShell initialTier={initialTier}>
        <p data-testid="workspace-slot">workspace-slot</p>
      </CreationHomeShell>
    </QueryClientProvider>,
  );
}

describe("CreationHomeShell (desktop default render)", () => {
  it("renders the persistent rail, overlay inspector and the /projects entry", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-shell"');
    expect(html).toContain('data-tier="desktop"');
    expect(html).toContain('aria-label="Creation sessions"');
    expect(html).toContain('aria-label="Asset inspector"');
    expect(html).toContain('href="/projects"');
    expect(html).toContain("workspace-slot");
    // Desktop keeps the persistent rail visible; the inspector starts closed.
    expect(html).toContain('aria-label="Creation sessions" aria-hidden="false"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
    expect(html).toContain("inert");
  });

  it("exposes settings and the inspector toggle without a history toggle", () => {
    const html = renderShell();
    expect(html).toContain('aria-label="Settings"');
    expect(html).toContain('aria-label="Open assets"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
    expect(html).not.toContain('aria-label="Open session history"');
    expect(html).not.toContain('aria-label="Close session history"');
  });

  it("keeps the drawer state attributes on the shell root", () => {
    const html = renderShell();
    expect(html).toContain('data-rail-drawer="false"');
    expect(html).toContain('data-inspector-open="false"');
    // The persistent third column is gone — no collapsed-state attribute.
    expect(html).not.toContain("data-inspector-collapsed");
  });

  it("keeps the rail aside before the center main for grid auto-placement", () => {
    // 20260912 grid regression: the workspace must never land in the rail's
    // column — the rail precedes the center in document order.
    const html = renderShell();
    expect(html.indexOf('class="creation-rail"')).toBeLessThan(
      html.indexOf('class="creation-center"'),
    );
  });
});

describe("CreationHomeShell tier-driven aria (D-011 原四档 + overlay 检查器)", () => {
  it("hides the rail and inspector drawers on mobile", () => {
    const html = renderShell("mobile");
    expect(html).toContain('data-tier="mobile"');
    expect(html).toContain('aria-label="Creation sessions" aria-hidden="true"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
    expect(html).toContain("inert");
    expect(html).toContain('aria-label="Open session history"');
  });

  it("keeps the complete tablet rail visible without a history toggle", () => {
    const html = renderShell("tablet");
    expect(html).toContain('data-tier="tablet"');
    expect(html).not.toContain('aria-label="Open session history"');
    // The complete 232px session-list rail is persistent; only the inspector starts hidden.
    expect(html).toContain('aria-label="Creation sessions" aria-hidden="false"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
  });

  it("keeps the laptop rail persistent and the inspector overlay closed", () => {
    const html = renderShell("laptop");
    expect(html).toContain('data-tier="laptop"');
    expect(html).toContain('aria-label="Open assets"');
    expect(html).not.toContain('aria-label="Open session history"');
    expect(html).toContain('aria-label="Creation sessions" aria-hidden="false"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
  });

  it("wires the composer quick actions (upload / reference) to the card", () => {
    // children override the central slot, so render the default wiring here.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell />
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Upload asset"');
    expect(html).toContain('aria-label="Add reference"');
    expect(html).toContain('class="creation-composer-frame"');
  });
});

describe("creationHome.css breakpoint tripwire (D-011 layout table)", () => {
  it("declares the four tier media queries and the persistent column widths", () => {
    expect(cssSource).toContain("@media (min-width: 1440px)");
    expect(cssSource).toContain("@media (min-width: 1024px) and (max-width: 1439.98px)");
    expect(cssSource).toContain("@media (min-width: 768px) and (max-width: 1023.98px)");
    expect(cssSource).toContain("@media (max-width: 767.98px)");
    // desktop/laptop: persistent rail + fluid center (no third column).
    expect(cssSource).toContain("grid-template-columns: 248px minmax(640px, 1fr)");
    expect(cssSource).toContain("grid-template-columns: 232px minmax(640px, 1fr)");
    // tablet: the complete 232px session-list rail remains persistent.
    expect(cssSource).toContain("grid-template-columns: 232px minmax(560px, 1fr)");
    expect(cssSource).not.toContain("grid-template-columns: 72px minmax(560px, 1fr)");
    // inspector: 360px overlay slide-over at every tier
    expect(cssSource).toContain("width: 360px");
  });

  it("keeps the 920px center cap, 56px top bar, 16px mobile gutters and a11y rules", () => {
    expect(cssSource).toContain("max-width: 920px");
    expect(cssSource).toContain("grid-template-rows: 56px minmax(0, 1fr)");
    expect(cssSource).toContain("padding: 16px");
    expect(cssSource).toContain("prefers-reduced-motion");
    // D-010: visible keyboard focus from the theme accent token.
    expect(cssSource).toContain(":focus-visible");
    expect(cssSource).toContain("rgb(var(--color-accent))");
    // D-010: every color reads the theme tokens — no hex palette in the shell.
    expect(cssSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("keeps the hero backdrop and the glass composer card token-pure", () => {
    // Hero: pure CSS gradients, no external imagery.
    expect(cssSource).toMatch(/\.creation-hero\s*{[^}]*background:\s*\n?\s*radial-gradient/s);
    expect(cssSource).not.toMatch(/url\(/);
    // Glass card: frosted panel token + blur + large radius + 880px cap.
    expect(cssSource).toMatch(/backdrop-filter: blur\(24px\)/);
    expect(cssSource).toContain("border-radius: 24px");
    expect(cssSource).toContain("rgb(var(--color-panel) / 0.6)");
    expect(cssSource).toContain("max-width: 880px");
  });

  it("keeps spec chips on one scrollable line with the 44px submit pinned at the end", () => {
    expect(cssSource).toMatch(
      /\.generation-composer-chips\s*{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/s,
    );
    expect(cssSource).toMatch(/\.generation-composer-chips > \*\s*{[^}]*white-space: nowrap;/s);
    expect(cssSource).toMatch(/\.generation-composer-submit\s*{[^}]*flex: 0 0 44px;/s);
  });

  it("pins the rail to column 1 and moves the center to column 2 on two-column tiers", () => {
    // 20260912 grid regression fix: explicit placement, no reliance on the
    // auto-placement cursor (mobile keeps the center in the single column).
    expect(cssSource).toMatch(/\.creation-rail\s*{[^}]*grid-column: 1;/s);
    expect(cssSource).toMatch(/\.creation-center\s*{[^}]*grid-column: 1;/s);
    const tierBlocks = cssSource.slice(
      cssSource.indexOf("@media (min-width: 768px) and (max-width: 1023.98px)"),
    );
    expect(tierBlocks).toMatch(/\.creation-center\s*{[^}]*grid-column: 2;/s);
  });
});
