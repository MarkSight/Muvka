import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationHomeShell } from "./CreationHomeShell";

// 纯 `react-dom/server` 渲染没有 Next.js app router 上下文，
// 照抄 app-router 页面测试用的 `<a>`/`<router>` 静态存根。
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    title,
    className,
  }: {
    href: string;
    children: React.ReactNode;
    title?: string;
    className?: string;
  }) => React.createElement("a", { href, title, className }, children),
}));

/* T-E06-F02-032 集成：Shell 默认中央接线 CreationWorkspace + Composer + Shelf；
 * children 覆盖语义保持（T031 兼容）。2026-09-12 重设计后断言新 DOM：Hero 标题 +
 * 玻璃卡 composer（2026-09-25 起无卡片快捷按钮）；2026-09-25 货架重设计为「已有项目」。 */

// 每次渲染新建 QueryClient 并关掉重试：用例之间不共享缓存，静态渲染稳定落在
// 「身份未返回、列表为空」的初始态，不必等异步取数。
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
    expect(html).toContain('class="rail-brand-name font-display"');
    expect(html).toContain("Turn stories into moving pictures.");
    expect(html).toContain('data-composer="true"');
    // 2026-09-25 货架重设计：只剩已有项目卡片，没有私人卡，也没有草稿保留提示。
    expect(html).toContain("Existing projects");
    expect(html).not.toContain('data-scope-card="private"');
    expect(html).not.toContain("Private creation");
    expect(html).not.toContain("Your draft and references will carry into the new session.");
  });

  it("keeps the GenerationComposer submit affordance wired", () => {
    const html = renderShell();
    expect(html).toContain('data-generation-submit="true"');
    expect(html).toContain("Generate");
    expect(html).toContain('aria-label="Prompt"');
    // 20260925 工具栏重设计: 图片/视频 is one dropdown trigger (default video).
    expect(html).toContain('data-composer-trigger="modality"');
    expect(html).toContain("Video generation");
    // 2026-09-25：卡片上的方形快捷按钮已移除，composer 保留自己的作用域感知上传入口（F-015）。
    expect(html).not.toContain("creation-composer-action");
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
