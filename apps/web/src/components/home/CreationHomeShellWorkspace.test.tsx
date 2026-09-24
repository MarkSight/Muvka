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

/* T-E06-F02-032 集成：Shell 默认中央接线 CreationWorkspace + Composer + Shelf；
 * children 覆盖语义保持（T031 兼容）。20260912 重设计后断言新 DOM：
 * Hero 标题 + 玻璃卡 composer（快捷按钮）；作用域货架结构不变。 */

function renderShell(children?: React.ReactNode): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <CreationHomeShell>{children}</CreationHomeShell>
    </QueryClientProvider>,
  );
}

describe("CreationHomeShell default workspace wiring (T-E06-F02-032)", () => {
  it("renders the hero empty workspace with the composer and scope shelf", () => {
    const html = renderShell();
    expect(html).toContain('data-workspace-view="empty"');
    expect(html).toContain('class="creation-hero"');
    expect(html).toContain('class="creation-hero-title"');
    expect(html).toContain("Imagine it. Create it.");
    expect(html).toContain('data-composer="true"');
    expect(html).toContain('data-scope-card="private"');
    expect(html).toContain("Private creation");
    // D-003: the draft-kept declaration ships with the shelf.
    expect(html).toContain("Your draft and references will carry into the new session.");
  });

  it("keeps the GenerationComposer submit affordance wired", () => {
    const html = renderShell();
    expect(html).toContain('data-generation-submit="true"');
    expect(html).toContain("Generate");
    expect(html).toContain('aria-label="Prompt"');
    expect(html).toContain('aria-pressed="true" data-modality-tab="video"');
    // 20260912: the glass card frame carries the upload/reference quick actions.
    expect(html).toContain('aria-label="Upload asset"');
    expect(html).toContain('aria-label="Add reference"');
    // F-015: the composer also gets its own inline scope-aware upload entry.
    expect(html).toContain('data-composer-upload="true"');
  });

  it("lets children override the central slot (T031 slot contract)", () => {
    const html = renderShell(<p data-testid="workspace-slot">workspace-slot</p>);
    expect(html).toContain("workspace-slot");
    expect(html).not.toContain('data-composer="true"');
    expect(html).not.toContain('data-workspace-view="empty"');
  });

  it("keeps the committed-chip slot absent before any active thread", () => {
    const html = renderShell();
    expect(html).not.toContain("data-scope-chip");
  });

  it("stays on the existing shell regions and entries (T031 零回归)", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-shell"');
    expect(html).toContain('aria-label="Creation sessions"');
    expect(html).toContain('href="/projects"');
  });
});
