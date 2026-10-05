/**
 * `/projects` 的 URL 意图契约（D-008/F-010）。
 *
 * 首页项目架只发 `projectListHref({mode})` 链接，`/projects` 页是唯一消费方。这些用例
 * 用真实 URL 查询串驱动页面，核对 owner 定义的三种意图：
 *   browse → 普通列表
 *   search → 聚焦项目筛选框（`?search=1`）或预填关键词（`?q=`）
 *   create → 创建表单已在 <main> 内展开
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/AdminPreview", () => ({ AdminPreview: () => null }));
vi.mock("@/components/settings/SettingsModal", () => ({ SettingsModal: () => null }));

import { api } from "@/lib/api";
import ProjectsPage from "./page";

// 桌面视口：统一侧栏在 1280px 以下会自动收起（sidebarCollapse.ts）。
window.innerWidth = 1440;

const apiMock = vi.mocked(api);
const t = DICTIONARIES.en;

function project(id: string, name: string) {
  return {
    id,
    name,
    intro: "",
    projectType: "comic_drama",
    genre: "",
    artStyle: "",
    episodeCount: 1,
    episodeDurationSec: 8,
    videoRatio: "16:9",
    imageQuality: "768P",
    deletedAt: 0,
    updatedAt: 1,
  };
}

/** 按 `projectListHref` 链接的写法把 URL 播下去。 */
function goto(search: string) {
  window.history.replaceState({}, "", `/projects${search}`);
}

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
    if (input === "/api/projects") {
      return {
        projects: [project("prj_A", "Alpha drama"), project("prj_B", "Beta promo")],
        trashedProjects: [],
      };
    }
    if (input === "/api/scenarios") return { scenarios: [] };
    return {};
  });
  // 身份 owner 通过全局 fetch 读 /api/auth/me。
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ user: { id: "usr_1", name: "U", locale: "en", role: "user" } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    ),
  );
  goto("");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  goto("");
});

describe("/projects URL intent", () => {
  it("browse (no params) renders the full list with an idle filter", async () => {
    renderPage();

    expect(await screen.findByText("Alpha drama")).toBeDefined();
    expect(screen.getByText("Beta promo")).toBeDefined();
    const search = screen.getByTestId("projects-search") as HTMLInputElement;
    expect(search.value).toBe("");
    // 筛选框挂在共享侧栏的 search 槽位（D-002），不是页头另起的一条控件带。
    expect(within(screen.getByTestId("sidebar-search")).getByTestId("projects-search")).toBe(
      search,
    );
  });

  it("?create=1 opens the create form inside <main> on arrival", async () => {
    goto("?create=1");
    renderPage();

    expect(await screen.findByLabelText(t.projectName)).toBeDefined();
    expect(
      (document.querySelector("main") as HTMLElement).contains(
        screen.getByLabelText(t.projectName),
      ),
    ).toBe(true);
  });

  it("?search=1 focuses the project filter without a term", async () => {
    goto("?search=1");
    renderPage();

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("projects-search")));
    expect(await screen.findByText("Alpha drama")).toBeDefined();
  });

  it("?q=<term> pre-fills the filter and narrows the list", async () => {
    goto("?q=beta");
    renderPage();

    const search = (await screen.findByTestId("projects-search")) as HTMLInputElement;
    await waitFor(() => expect(search.value).toBe("beta"));
    await waitFor(() => expect(screen.queryByText("Alpha drama")).toBeNull());
    expect(screen.getByText("Beta promo")).toBeDefined();
  });

  it("distinguishes 'no match' from 'no projects'", async () => {
    goto("?q=gamma");
    renderPage();

    expect(await screen.findByTestId("projects-search-empty")).toBeDefined();
    expect(screen.getByText(t.projectsSearchEmpty)).toBeDefined();
    expect(screen.queryByText(t.empty)).toBeNull();

    // 清空关键词恢复完整列表。
    fireEvent.change(screen.getByTestId("projects-search"), { target: { value: "" } });
    await waitFor(() => expect(screen.getByText("Alpha drama")).toBeDefined());
  });

  it("keeps the unfiltered empty-account message for a really empty list", async () => {
    apiMock.mockImplementation(async (input: string) => {
      if (input === "/api/projects") return { projects: [], trashedProjects: [] };
      if (input === "/api/scenarios") return { scenarios: [] };
      return {};
    });
    renderPage();

    expect(await screen.findByText(t.projectsEmptyTitle)).toBeDefined();
    expect(screen.queryByTestId("projects-search-empty")).toBeNull();
  });
});
