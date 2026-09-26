/**
 * `/projects` 外壳布局契约：侧栏不得吃掉整个视口。
 *
 * 页面自己持有一个 flex 行外壳（`flex h-screen overflow-hidden`），第一个子元素是共享的
 * AppSidebar。AppSidebar 的 `container` 尺寸是 `h-full w-full shrink-0`：放在 CSS 网格
 * 单元格里没问题（首页的 `.creation-rail` 就是），但在 flex 行里 `w-full` 会解析成容器
 * 的 100%，`shrink-0` 又禁止收缩，于是侧栏占满整个视口，<main> 被排到右边界之外、
 * 被外壳的 `overflow-hidden` 藏掉。
 *
 * 实测回归（1600px 视口）：aside 宽 1600px，main 在 x=1600 处、宽 64px。项目列表和创建
 * 表单都看不见，点「New project」看起来像没反应。
 * 来源 docs/fixlog/2026-09-21-项目页侧栏占满视口.md。
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/AdminPreview", () => ({ AdminPreview: () => null }));
vi.mock("@/components/settings/SettingsModal", () => ({ SettingsModal: () => null }));

import { api } from "@/lib/api";
import ProjectsPage from "./page";

// 桌面视口：统一侧栏在 1280px 以下会自动收起（sidebarCollapse.ts）。
window.innerWidth = 1440;

const apiMock = vi.mocked(api);

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ProjectsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation(async (input: string) => {
    if (input === "/api/projects") return { projects: [], trashedProjects: [] };
    if (input === "/api/scenarios") return { scenarios: [] };
    return {};
  });
  // AccountDock 的 useCurrentUser 用全局 fetch（不是 `api` 包装器）读 /api/auth/me，
  // 并和页面共用 ["me"] 这个 query key。
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ user: { id: "usr_1", name: "U" } }))),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/projects shell layout", () => {
  it("keeps viewport sizing on the rail inside the flex-row shell", () => {
    renderPage();

    const sidebar = screen.getByTestId("app-sidebar");
    const main = document.querySelector("main");
    const shell = sidebar.parentElement;

    // 侧栏与内容列是同一个被裁切外壳里的 flex 兄弟节点。
    expect(shell?.className).toContain("flex");
    expect(shell?.className).toContain("overflow-hidden");
    expect(main?.parentElement).toBe(shell);

    // 尺寸按视口算：`h-screen w-52 lg:w-60`。若按容器算就会写上 `w-full`，
    // 那会把 <main> 挤到屏幕外、内容宽度归零。
    expect(sidebar.className).toContain("w-52");
    expect(sidebar.className).toContain("lg:w-60");
    expect(sidebar.className).not.toContain("w-full");

    // <main> 保留这一对里可收缩、可伸展的那一半。
    expect(main?.className).toContain("flex-1");
    expect(main?.className).toContain("min-w-0");
  });

  it("renders the create form inside <main>, so opening it is visible", () => {
    renderPage();

    const main = document.querySelector("main") as HTMLElement;
    expect(main.querySelector("input")).toBeNull();

    fireEvent.click(within(screen.getByTestId("sidebar-primary-action")).getByRole("button"));

    // 表单属于内容列；把它渲染在 <main> 之外（或被占满视口的侧栏挡住）会让这次点击
    // 看起来像没反应。
    expect(main.querySelector("input")).not.toBeNull();
  });
});
