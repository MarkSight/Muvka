// @vitest-environment jsdom
/**
 * regression: 项目资料未进入小说原创设定（2026-10-05-novel-project-prefill）
 * 复盘：docs/fixlog/2026-10-05-novel-project-prefill.md
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const browser = vi.hoisted(() => ({
  projectId: "prj_a",
  projects: {} as Record<string, Record<string, unknown>>,
  novels: {} as Record<string, Record<string, unknown> | null>,
  calls: [] as Array<{ path: string; method: string; body?: Record<string, unknown> }>,
  failPath: "" as string,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: browser.projectId }),
  useSearchParams: () => ({ get: () => null }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    t: {
      novel: "Novel",
      novelSetup: "Setup",
      storyBible: "Story Bible",
      chapters: "Chapters",
      events: "Events",
      loading: "Loading",
      authorNew: "Author new",
      importExisting: "Import existing",
      novelTitle: "Title",
      novelIdea: "Story idea",
      novelTone: "Tone (optional)",
      wordsPerChapter: "Words per chapter",
      totalChapters: "Total chapters",
      generateBible: "Generate story bible",
      saveNovelSetup: "Save setup",
      importNovel: "Import novel",
      pasteNovel: "Paste novel text",
      novelSetupSaveFailed: "Could not save novel setup",
      retry: "Retry",
      novelSetupLoadFailed: "Could not load novel setup",
    },
  }),
}));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import { api } from "@/lib/api";
import NovelPage from "./page";

const apiMock = vi.mocked(api);

function project(id: string, name: string, intro: string) {
  return {
    id,
    name,
    intro,
    projectType: "comic_drama",
    genre: "fantasy",
    artStyle: "2d_chinese_guofeng",
    episodeCount: 60,
    episodeDurationSec: 90,
    videoRatio: "9:16",
    imageQuality: "1080p",
  };
}

function renderPage(projectId = "prj_a") {
  browser.projectId = projectId;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <NovelPage />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

function field(name: string): HTMLInputElement | HTMLTextAreaElement {
  return screen.getByPlaceholderText(name) as HTMLInputElement | HTMLTextAreaElement;
}

beforeEach(() => {
  browser.projectId = "prj_a";
  browser.projects = {
    prj_a: project("prj_a", "山海录", "第一行\n第二行"),
    prj_b: project("prj_b", "雾城", "另一项目的创意"),
  };
  browser.novels = { prj_a: null, prj_b: null };
  browser.calls = [];
  browser.failPath = "";
  apiMock.mockReset();
  apiMock.mockImplementation(async (input, init) => {
    const path = String(input);
    const method = (init as { method?: string } | undefined)?.method ?? "GET";
    const body = (init as { json?: Record<string, unknown> } | undefined)?.json;
    browser.calls.push({ path, method, body });
    if (path.includes("/api/projects/") && path.endsWith("/novel/bible")) {
      return { taskId: "task_1" } as never;
    }
    if (path.includes("/api/projects/") && path.endsWith("/novel")) {
      const projectId = path.split("/api/projects/")[1]?.split("/")[0] ?? "";
      if (browser.failPath === "novels") throw new Error("novel read failed");
      if (method === "PUT") {
        const row = {
          id: "nov_saved",
          projectId,
          title: body?.title,
          idea: body?.idea,
          mode: "authored",
          styleId: "",
          status: "draft",
          setup: {
            ...(body?.setup as Record<string, unknown> | undefined),
            projectPrefillVersion: 1,
          },
        };
        browser.novels[projectId] = row;
        return { novel: row } as never;
      }
      return { novels: browser.novels[projectId] ? [browser.novels[projectId]] : [] } as never;
    }
    if (path.includes("/chapters?")) return { chapters: [] } as never;
    if (path.endsWith("/tasks")) return { tasks: [] } as never;
    if (path.endsWith("/events")) return { events: [] } as never;
    if (path.endsWith("/novel/bible")) return { bible: null } as never;
    const projectDetailMatch = path.match(/^\/api\/projects\/([^/]+)$/);
    if (projectDetailMatch) {
      const projectId = projectDetailMatch[1] ?? "";
      if (browser.failPath === "project") throw new Error("project read failed");
      return { project: browser.projects[projectId], scenario: {} } as never;
    }
    return {} as never;
  });
});

afterEach(() => cleanup());

describe("regression: 项目资料未进入小说原创设定（2026-10-05-novel-project-prefill）", () => {
  it("regression: 新项目标题和多行介绍回填并保存空值后重进保持不变（2026-10-05-novel-project-prefill）", async () => {
    renderPage();

    await waitFor(() => expect(field("Title").value).toBe("山海录"));
    expect(field("Story idea").value).toBe("第一行\n第二行");
    expect(screen.getByLabelText("Words per chapter")).toHaveProperty("value", "2000");
    expect(screen.getByLabelText("Total chapters")).toHaveProperty("value", "12");
    expect(screen.getByLabelText("Tone (optional)")).toHaveProperty("value", "");
    expect(
      (screen.getByRole("button", { name: "Generate story bible" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    fireEvent.change(field("Title"), { target: { value: "用户标题" } });
    fireEvent.change(field("Story idea"), { target: { value: "" } });
    expect(
      (screen.getByRole("button", { name: "Generate story bible" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save setup" }));
    await waitFor(() =>
      expect(
        browser.calls.some((call) => call.method === "PUT" && call.path.endsWith("/novel")),
      ).toBe(true),
    );
    expect(
      browser.calls.some((call) => call.method === "POST" && call.path.endsWith("/novel/bible")),
    ).toBe(false);

    cleanup();
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));
    await waitFor(() => expect(field("Title").value).toBe("用户标题"));
    expect(field("Story idea").value).toBe("");
  });

  it("regression: 切换 projectId 不串用上一项目表单（2026-10-05-novel-project-prefill）", async () => {
    const view = renderPage("prj_a");
    await waitFor(() => expect(field("Title").value).toBe("山海录"));
    fireEvent.change(field("Title"), { target: { value: "A 的草稿" } });

    browser.projectId = "prj_b";
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <NovelPage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(field("Title").value).toBe("雾城"));
    expect(field("Story idea").value).toBe("另一项目的创意");
  });

  it("regression: 已保存小说的空值优先于项目资料（2026-10-05-novel-project-prefill）", async () => {
    browser.novels.prj_a = {
      id: "nov_saved",
      projectId: "prj_a",
      title: "已保存标题",
      idea: "",
      mode: "authored",
      styleId: "",
      status: "draft",
      setup: {
        projectPrefillVersion: 1,
        chapterTargetWords: null,
        targetChapters: null,
        tone: "",
      },
    };
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));

    await waitFor(() => expect(field("Title").value).toBe("已保存标题"));
    expect(field("Story idea").value).toBe("");
    expect(screen.getByLabelText("Words per chapter")).toHaveProperty("value", "");
    expect(screen.getByLabelText("Total chapters")).toHaveProperty("value", "");
    expect(screen.getByLabelText("Tone (optional)")).toHaveProperty("value", "");
    expect(
      (screen.getByRole("button", { name: "Generate story bible" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("regression: 旧未命名空白草稿首次读取补齐项目资料（2026-10-05-novel-project-prefill）", async () => {
    browser.novels.prj_a = {
      id: "nov_legacy",
      projectId: "prj_a",
      title: "__untitled_novel__",
      idea: "",
      mode: "authored",
      styleId: "",
      status: "draft",
      setup: { chapterTargetWords: 2000, targetChapters: 12 },
    };
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));

    await waitFor(() => expect(field("Title").value).toBe("山海录"));
    expect(field("Story idea").value).toBe("第一行\n第二行");
  });

  it("regression: 项目或小说读取失败不显示空白表单（2026-10-05-novel-project-prefill）", async () => {
    browser.failPath = "project";
    renderPage();
    const projectError = await screen.findByRole("alert");
    expect(projectError.textContent).toContain("project read failed");
    expect(screen.queryByPlaceholderText("Title")).toBeNull();

    cleanup();
    browser.failPath = "novels";
    renderPage();
    const novelError = await screen.findByRole("alert");
    expect(novelError.textContent).toContain("novel read failed");
    expect(screen.queryByPlaceholderText("Title")).toBeNull();
  });
});
