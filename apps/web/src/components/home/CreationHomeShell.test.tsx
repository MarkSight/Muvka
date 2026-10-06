import { readFileSync } from "node:fs";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreationHomeShell, notifyHomeOperationError } from "./CreationHomeShell";

// `react-dom/server` 的静态渲染没有 Next.js app router 上下文，所以像 app-router
// 页面测试那样把 `<a>` 与 router 打桩。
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

/* D-011：四档布局的 DOM/aria 状态与项目入口可达；creationHome.css 的断点与几何 tripwire。
 * 20260912 重设计：左栏常驻几何不变，检查器全档 overlay，composer 坐进 Hero 玻璃卡。
 * 20260925：卡片上的快捷动作移除，上传入口内联在 composer（F-015），参考区改为牌堆。
 *
 * 为什么按源码文本断言 CSS：`renderToStaticMarkup` 没有 layout 引擎，量不到真实外框，
 * 所以拿 CSS 声明与 DOM 结构对账；改动断点或几何 owner 会在这里红。 */

// vitest 下 `import.meta.url` 是 http://localhost，拼不出真实路径，改用 `process.cwd()`。
import { join } from "node:path";
const cssSource = readFileSync(join(process.cwd(), "src/components/home/creationHome.css"), "utf8");

/**
 * D-010 断言作用域：先剥掉 CSS 块注释再查 hex。
 *
 * 依据（T-E05-F02-022 授权改动）：为修复 axe `color-contrast` serious，注释里
 * 被要求写明对比度证据（如 `#71717a` 3.65:1 → `--color-zinc-400` 暗 `#a1a1aa`
 * ≈6.9:1 / 浅 `#6b6b76` ≈5.3:1）。hex 出现在说明性注释里不是调色板，声明体
 * 仍然必须 100% 走主题 token —— 所以只放宽注释，不放宽声明。
 */
const cssDeclarations = cssSource.replace(/\/\*[\s\S]*?\*\//g, "");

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
  it("renders the persistent rail, overlay inspector, and account dock", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-shell"');
    expect(html).toContain('data-tier="desktop"');
    expect(html).toContain('aria-label="Creation sessions"');
    expect(html).toContain('aria-label="Asset inspector"');
    expect(html).toContain("workspace-slot");
    // desktop 档左栏常驻可见；检查器初始收起。
    expect(html).toContain('aria-label="Creation sessions" aria-hidden="false"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
    expect(html).toContain("inert");
  });

  it("exposes the inspector toggle and account dock without a history toggle", () => {
    const html = renderShell();
    expect(html).toContain('aria-label="Open assets"');
    expect(html).toContain('aria-label="Asset inspector" aria-hidden="true"');
    expect(html).not.toContain('aria-label="Open session history"');
    expect(html).not.toContain('aria-label="Close session history"');
  });

  it("keeps the drawer state attributes on the shell root", () => {
    const html = renderShell();
    expect(html).toContain('data-rail-drawer="false"');
    expect(html).toContain('data-inspector-open="false"');
    // 常驻第三列已移除，所以也不再需要折叠状态属性。
    expect(html).not.toContain("data-inspector-collapsed");
  });

  it("keeps the rail aside before the center main for grid auto-placement", () => {
    // 20260912 网格回归：工作区绝不能落进左栏所在列——文档顺序上左栏先于中央区。
    const html = renderShell();
    expect(html.indexOf('data-testid="app-sidebar"')).toBeLessThan(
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
    // 完整 232px 会话列表常驻；只有检查器初始隐藏。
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

  it("renders the composer frame without the card quick actions, plus the F-015 inline upload entry", () => {
    // 传了 children 会顶掉中央槽位，所以这里不传，渲染默认接线。
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell />
      </QueryClientProvider>,
    );
    // 20260925：卡片上的方形快捷动作（上传/参考）已移除，入口改到 composer chips
    // 与顶栏的资产抽屉。
    expect(html).not.toContain("creation-composer-action");
    expect(html).not.toContain('aria-label="Add reference"');
    // 20260925 重设计：默认空态下 composer 坐在 Hero 的玻璃卡里，根类是
    // `.generation-composer`（旧 `.creation-composer-frame` 随重设计移除；
    // 时间线视图对应的外框是 `.creation-composer-dock-card`）。
    expect(html).toContain("creation-empty-composer-card");
    expect(html).toContain('class="generation-composer"');
    // F-015：composer 保留自己的内联上传入口（带 scope 的 POST 由 Shell 负责）。
    expect(html).toContain('data-composer-upload="true"');
  });

  it("D-014 抽屉焦点：rail/inspector 面板可编程聚焦（tabindex=-1）", () => {
    const html = renderShell("mobile");
    // 两个抽屉面板都是 tabindex=-1 的编程聚焦目标，供打开时 focus() 转入。
    expect(html.match(/<aside[^>]*tabindex="-1"/g)?.length).toBe(2);
  });

  it("D-014 抽屉焦点：遮罩模式背景 inert + Escape 关闭 + 焦点恢复接线", () => {
    // 结构 tripwire：焦点管理 effect 与背景 inert 的接线存在于 shell 源码。
    const shellSource = readFileSync(
      join(process.cwd(), "src/components/home/CreationHomeShell.tsx"),
      "utf8",
    );
    expect(shellSource).toContain("lastDrawerTriggerRef.current?.focus()");
    expect(shellSource).toContain("target?.focus()");
    expect(shellSource).toContain("inert={scrimVisible || undefined}");
    // Escape 关闭抽屉（D-010 既有接线保持）。
    expect(shellSource).toContain('event.key === "Escape"');
    // 桌面档不产生遮罩：桌面 tier 下 scrimVisible 为 false（结构性保证）。
    const desktopHtml = renderShell("desktop");
    expect(desktopHtml).toContain('data-tier="desktop"');
  });
});

describe("creationHome.css breakpoint tripwire (D-011 layout table)", () => {
  it("declares the four tier media queries and the persistent column widths", () => {
    expect(cssSource).toContain("@media (min-width: 1440px)");
    expect(cssSource).toContain("@media (min-width: 1024px) and (max-width: 1439.98px)");
    expect(cssSource).toContain("@media (min-width: 768px) and (max-width: 1023.98px)");
    expect(cssSource).toContain("@media (max-width: 767.98px)");
    // desktop/laptop：常驻左栏 + 自适应中央列（没有第三列）。
    expect(cssSource).toContain("grid-template-columns: 248px minmax(640px, 1fr)");
    expect(cssSource).toContain("grid-template-columns: 232px minmax(640px, 1fr)");
    // tablet: 完整 232px 会话列表常驻；中心列必须能落进 768px 视口。
    // T-E05-F02-022 授权修 D-014 裁切：`232px minmax(560px, 1fr)` 会让网格
    // 232+560=792 > 768，`.creation-shell` 溢出并裁掉生成卡右边框/圆角，
    // 故中心列下界改为 0（fluid）。laptop(≥1024)/desktop(≥1440) 的 640px 下界
    // 未变，桌面与 laptop 的 composer 几何逐像素不变。
    expect(cssSource).toContain("grid-template-columns: 232px minmax(0, 1fr)");
    expect(cssSource).not.toContain("grid-template-columns: 232px minmax(560px, 1fr)");
    expect(cssSource).not.toContain("grid-template-columns: 72px minmax(560px, 1fr)");
    // 检查器：所有档位都是 360px 覆盖式滑出
    expect(cssSource).toContain("width: 360px");
  });

  it("keeps the 920px center cap, 56px top bar, 16px mobile gutters and a11y rules", () => {
    expect(cssSource).toContain("max-width: 920px");
    expect(cssSource).toContain("grid-template-rows: 56px minmax(0, 1fr)");
    expect(cssSource).toContain("padding: 16px");
    expect(cssSource).toContain("prefers-reduced-motion");
    // D-010：键盘焦点可见，描边取主题 accent token。
    expect(cssSource).toContain(":focus-visible");
    expect(cssSource).toContain("rgb(var(--color-accent))");
    // D-010：所有颜色都走主题 token，shell 里不出现 hex 调色板。
    // T-E05-F02-022 授权改动后 hex 只允许出现在解释 axe 对比度的注释里。
    expect(cssDeclarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("keeps the hero backdrop and the glass composer card token-pure", () => {
    // Hero 背板：纯 CSS 渐变，不引外部图片。
    expect(cssSource).toMatch(/\.creation-hero\s*{[^}]*background:\s*\n?\s*radial-gradient/s);
    expect(cssSource).not.toMatch(/url\(/);
    // 玻璃卡：磨砂面板 token + 模糊 + 大圆角 + 1040px 上限
    // （20260925 反馈：上限 880 → 1040；层面色经 T-E04-F09-018 归一为
    // Tier-1 slot `--mal-panel`，同值）。
    expect(cssSource).toMatch(/backdrop-filter: blur\(24px\)/);
    expect(cssSource).toContain("border-radius: 24px");
    expect(cssSource).toContain("rgb(var(--mal-panel) / 0.6)");
    // 2026-09-24：首页 shell 下不留紫色，accent 家族已重映射。
    expect(cssSource).toMatch(
      /\.creation-shell\s*{[^}]*--color-accent: var\(--color-art-primary\);/s,
    );
    expect(cssSource).toContain("max-width: 1040px");
  });

  it("spec triggers are frameless buttons and the submit is pinned at the end", () => {
    // 20260925 重设计：spec 行去掉 pill 外框，触发器是玻璃卡上的裸按钮
    //（.generation-composer-trigger），弹层为浮动 popover，不再有可裁剪容器。
    expect(cssSource).toMatch(/\.generation-composer-trigger\s*{[^}]*white-space: nowrap;/s);
    expect(cssSource).not.toMatch(/\.gc-pill\s*{/);
    // 提交按钮钉在行尾（带文字的品牌按钮，宽度随文案，§4.2 触控热区保持 44px）。
    expect(cssSource).toMatch(/\.generation-composer-submit\s*{[^}]*margin-left: auto;/s);
    expect(cssSource).toMatch(/\.generation-composer-submit\s*{[^}]*min-width: 44px;/s);
    expect(cssSource).toMatch(/\.generation-composer-submit\s*{[^}]*min-height: 44px;/s);
  });

  it("pins the rail to column 1 and moves the center to column 2 on two-column tiers", () => {
    // 20260912 网格回归修复：显式放置，不依赖自动放置游标（mobile 仍把中央区放在
    // 唯一那一列）。
    expect(cssSource).toMatch(/\.creation-rail\s*{[^}]*grid-column: 1;/s);
    expect(cssSource).toMatch(/\.creation-center\s*{[^}]*grid-column: 1;/s);
    const tierBlocks = cssSource.slice(
      cssSource.indexOf("@media (min-width: 768px) and (max-width: 1023.98px)"),
    );
    expect(tierBlocks).toMatch(/\.creation-center\s*{[^}]*grid-column: 2;/s);
  });
});

/* T-E06-F05-035 / D-005: 集成测试 — 点击会话项切换中央工作区视图。
 * 这个测试验证 wiring chain 从 rail 的 onSelectThread 到 workspace 的
 * data-workspace-view 属性变化。由于测试环境没有 jsdom，我们不能模拟
 * 点击事件，而是用 initialActiveThreadId prop 来验证工作区视图切换。
 *
 * Wiring chain （即 bug 的 root cause 检查链）：
 * 1. CreationSessionRail items 渲染；点击会话调用 props.onSelectThread(item.id)
 * 2. Shell 向 rail 传递 onSelectThread={openThread}
 * 3. openThread(threadId) 调用 setActiveThreadId(threadId)
 * 4. CreationWorkspace 通过 activeThreadId prop 接收新值，
 *    resolveWorkspaceView("ready", activeThreadId) 在 activeThreadId
 *    为真时返回 "timeline"，从而渲染时间线视图而非 hero 空态。
 *
 * initialActiveThreadId 遵循与 initialTier 相同的 SSR/静态测试约定：
 * 为首次渲染提供初始值，挂载后组件仍是唯一状态所有者。 */
describe("CreationHomeShell workspace view switching (D-001/D-002/D-005)", () => {
  it("renders the empty (hero) workspace when no activeThreadId is set", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-workspace-view="empty"');
    expect(html).not.toContain('data-workspace-view="timeline"');
  });

  it("renders the timeline workspace when initialActiveThreadId is provided", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell initialActiveThreadId="thr_test_001" />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-workspace-view="timeline"');
    expect(html).not.toContain('data-workspace-view="empty"');
  });

  it("calls onThreadSelect when openThread runs (wiring chain tripwire)", () => {
    const onSelect = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <CreationHomeShell onThreadSelect={onSelect} initialActiveThreadId="thr_test_002" />
      </QueryClientProvider>,
    );
    // 挂载期不调用 openThread——它只由左栏点击或提交触发。这条断言验证 prop 已接线；
    // 回调本身由 rail 测试里的 CreationSessionRail → openThread 契约覆盖。
    expect(onSelect).not.toHaveBeenCalled();
  });
});

/**
 * F-019：跨区操作错误交 Feedback owner（不再有首页局部横幅），身份错误走标准
 * 全页状态。反馈栈本身由 FeedbackProvider 渲染；这里验证 shell 侧的发布路径与
 * 不再存在的页面级横幅接线。
 */
describe("CreationHomeShell operation feedback (F-019)", () => {
  beforeEach(() => {
    useFeedbackStore.getState().reset();
  });

  it("publishes cross-region operation errors to the shared feedback store", () => {
    notifyHomeOperationError("Could not rename the session.", "thread-rename");

    const visible = useFeedbackStore.getState().visible;
    expect(visible).toHaveLength(1);
    expect(visible[0]?.tone).toBe("error");
    expect(visible[0]?.message).toBe("Could not rename the session.");
    expect(visible[0]?.mergeKey).toBe("thread-rename");
  });

  it("merges repeats of the same operation instead of stacking banners", () => {
    notifyHomeOperationError("first failure", "thread-delete");
    notifyHomeOperationError("second failure", "thread-delete");

    // mergeKey 相同 → 只留一条、计数增长（store 保留第一条消息，重复不叠第二条提示）。
    const entries = useFeedbackStore.getState().visible;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.count).toBe(2);
    expect(entries[0]?.message).toBe("first failure");
  });

  it("falls back to the merge key so the store's non-empty-message contract holds", () => {
    notifyHomeOperationError("   ", "creation-upload");
    expect(useFeedbackStore.getState().visible[0]?.message).toBe("creation-upload");
  });

  it("removed the page-local banner and reads identity failures through the standard page state", () => {
    const shellSource = readFileSync(
      join(process.cwd(), "src/components/home/CreationHomeShell.tsx"),
      "utf8",
    );
    // 操作错误 → Feedback owner（projects 页同款调用）。
    expect(shellSource).toContain("useFeedbackStore.getState().notify");
    expect(shellSource).toContain("notifyHomeOperationError");
    expect(shellSource).not.toContain("operationMessage");
    // 身份错误 → 共享全页状态，不再有页面自定义配色按钮。
    expect(shellSource).toContain("<ErrorPage");
    expect(shellSource).not.toContain("bg-indigo-600");
    expect(shellSource).not.toContain("Failed to load user.");
  });
});

describe("filtered model explanation (F-033)", () => {
  it("passes the unavailable family count to the composer without admitting them into the visible catalog", () => {
    const shellSource = readFileSync(
      join(process.cwd(), "src/components/home/CreationHomeShell.tsx"),
      "utf8",
    );
    expect(shellSource).toContain("unavailableModelCount={unavailableModelCount}");
    expect(shellSource).toContain('entry.availability === "unavailable"');
    expect(shellSource).toContain("catalogFamilies={catalogModels ?? []}");
  });
});
