// @vitest-environment jsdom
/**
 * regression: 项目资料未进入小说原创设定（2026-10-05-novel-project-prefill）
 * 复盘：docs/fixlog/2026-10-05-novel-project-prefill.md
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const browser = vi.hoisted(() => ({
  projectId: "prj_a",
  projects: {} as Record<string, Record<string, unknown>>,
  novels: {} as Record<string, Record<string, unknown> | null>,
  calls: [] as Array<{ path: string; method: string; body?: Record<string, unknown> }>,
  failPath: "" as string,
  bible: null as Record<string, unknown> | null,
  chapters: [] as Array<Record<string, unknown>>,
  tasks: [] as Array<Record<string, unknown>>,
  events: [] as Array<Record<string, unknown>>,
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
      settings: "Settings",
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
      pasteNovel: "Paste novel text",
      novelSetupSaveFailed: "Could not save novel setup",
      retry: "Retry",
      skeletonSourceLockedHint: "Source locked while generating",
      selectAllRows: "Select all rows",
      extractEvents: "Extract events",
      novelChaptersExtractAll: "Extract all unextracted",
      generateOutline: "Generate outline",
      empty: "Nothing here yet",
      noOutlineYet: "No outline yet",
      writeChapter: "Write",
      writeAllChapters: "Write all remaining",
      chapterWritingChainStarted: "Writing started; remaining chapters will queue automatically.",
      chapterChainQueued: "{count} chapters queued",
      generating: "Generating",
      characters: "Characters",
      eventCore: "Core event",
      plotRelevance: "Plot",
      informationDensity: "Info",
      durationSecondsShort: "Sec",
      emotionalIntensity: "Emotion",
      adaptationValue: "Value",
      status: "Status",
      uiActions: "Actions",
      eventConfirm: "Confirm event",
      eventReject: "Reject event",
      eventEdit: "Edit event",
      eventSelectAll: "Select all",
      eventConfirmAll: "Confirm selected events",
      sendToScript: "Send to script",
      sourceAnchorJump: "Jump to source",
      collapseNode: "Collapse",
      expandNode: "Expand",
      novelEventState_pending: "Pending",
      novelEventState_confirmed: "Confirmed",
      novelEventState_edited: "Edited",
      novelEventState_rejected: "Rejected",
      novelEventUnconfirm: "Undo confirmation",
      novelEventRestore: "Restore",
      novelEventsMoreActions: "More actions",
      novelEventsConfirmedToast: "{count} events confirmed",
      novelEventConfirmedToast: "Event confirmed",
      novelEventUndoneToast: "Confirmation undone",
      novelEventRestoredToast: "Event restored",
      novelEventsGroupSummary: "{confirmed}/{total} confirmed",
      novelSetupLoadFailed: "Could not load novel setup",
    },
  }),
}));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import { api } from "@/lib/api";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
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
  browser.bible = null;
  browser.chapters = [];
  browser.tasks = [];
  browser.events = [];
  apiMock.mockReset();
  apiMock.mockImplementation(async (input, init) => {
    const path = String(input);
    const method = (init as { method?: string } | undefined)?.method ?? "GET";
    const body = (init as { json?: Record<string, unknown> } | undefined)?.json;
    browser.calls.push({ path, method, body });
    if (path.includes("/api/projects/") && path.endsWith("/novel/bible")) {
      if (method === "GET") return { bible: browser.bible } as never;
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
    const eventPatch = path.match(/\/events\/([^/?]+)$/);
    if (eventPatch && method === "PATCH") {
      const action = body?.action as string;
      const row = browser.events.find((e) => e.id === eventPatch[1]);
      if (row) {
        row.confirmState =
          action === "confirm" ? "confirmed" : action === "reject" ? "rejected" : "pending";
      }
      return {} as never;
    }
    if (path.includes("/chapters?")) return { chapters: browser.chapters } as never;
    const chapterId = path.match(/\/chapters\/([^/?]+)$/)?.[1];
    if (chapterId && method === "GET") return { chapter: browser.chapters.find((row) => row.id === chapterId) } as never;
    if (path.endsWith("/tasks")) return { tasks: browser.tasks } as never;
    if (path.endsWith("/events")) {
      return { events: browser.events.map((e) => ({ ...e })) } as never;
    }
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
    // 项目总集数 60：章节数默认跟随，而不是固定 12（F-009）。
    expect(screen.getByLabelText("Total chapters")).toHaveProperty("value", "60");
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
    fireEvent.click(screen.getByText("Settings", { selector: "summary" }));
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
    fireEvent.click(screen.getByText("Settings", { selector: "summary" }));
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
    fireEvent.click(screen.getByText("Settings", { selector: "summary" }));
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

it("opens existing prose and switches the single reader from the compact directory", async () => {
  browser.novels.prj_a = authoredNovel;
  browser.chapters = [
    chapterRow("c1", 0, { wordCount: 0, writeState: "idle" }),
    chapterRow("c2", 1, { content: "The lantern was already lit." }),
    chapterRow("c3", 2, { content: "She crossed the bridge." }),
  ];
  renderPage();
  const prose = await screen.findByText("The lantern was already lit.");
  expect(prose.closest("article")).not.toBeNull();
  expect(screen.queryByText("She crossed the bridge.")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Chapters" }), { target: { value: "c3" } });
  await screen.findByText("She crossed the bridge.");
  expect(screen.queryByText("The lantern was already lit.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Events" }));
  expect(screen.queryByText("She crossed the bridge.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Chapters" }));
  await screen.findByText("She crossed the bridge.");
});

describe("E2E 修复：Setup 默认章节数与自适应高度（F-009 / F-010）", () => {
  it("F-009: 已有小说但 setup 缺省 targetChapters 时取项目总集数", async () => {
    browser.novels.prj_a = {
      id: "nov_x",
      projectId: "prj_a",
      title: "标题",
      idea: "创意",
      mode: "authored",
      styleId: "",
      status: "draft",
      setup: { projectPrefillVersion: 1 },
    };
    renderPage();
    fireEvent.click(screen.getByText("Settings", { selector: "summary" }));
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));
    await waitFor(() => expect(field("Title").value).toBe("标题"));
    expect(screen.getByLabelText("Total chapters")).toHaveProperty("value", "60");
  });

  it("F-010: Setup 的故事创意文本域随内容增高，不固定高度", async () => {
    browser.projects.prj_a = project("prj_a", "山海录", "很长的创意。".repeat(200));
    renderPage();
    await waitFor(() => expect(field("Story idea").value).toContain("很长的创意"));
    expect((field("Story idea") as HTMLTextAreaElement).rows).toBeGreaterThan(8);
  });

  it("F-010: 圣经长文本域按内容增高", async () => {
    browser.novels.prj_a = {
      id: "nov_b",
      projectId: "prj_a",
      title: "标题",
      idea: "创意",
      mode: "authored",
      styleId: "",
      status: "draft",
      setup: { projectPrefillVersion: 1 },
    };
    browser.bible = {
      novelId: "nov_b",
      structured: { world: "世界观设定。".repeat(300) },
      content: "",
      state: "ready",
      errorReason: null,
    };
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Story Bible" }));
    const world = await waitFor(() => {
      const el = document.querySelector("#bible-world");
      expect(el).not.toBeNull();
      return el as HTMLTextAreaElement;
    });
    expect(world.rows).toBeGreaterThan(3);
  });
});

function chapterRow(id: string, index: number, over: Record<string, unknown> = {}) {
  return {
    id,
    index,
    title: `第${index + 1}章`,
    outline: "",
    summary: "",
    wordCount: 1000,
    writeState: "succeeded",
    writeError: null,
    eventState: "idle",
    eventError: null,
    ...over,
  };
}

const authoredNovel = {
  id: "nov_c",
  projectId: "prj_a",
  title: "标题",
  idea: "创意",
  mode: "authored",
  styleId: "",
  status: "draft",
  setup: { projectPrefillVersion: 1 },
};

describe("E2E 修复：章节列表任务后刷新与全选提取（F-014 / F-018）", () => {
  it("F-014: 大纲任务进入终态后章节列表自动刷新，不需手动刷新页面", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.tasks = [
      {
        id: "tsk_o",
        type: "chapter_outline_generation",
        state: "running",
        relatedObject: { kind: "novel", id: "nov_c" },
      },
    ];
    const view = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Chapters" }));
    await waitFor(() =>
      expect(browser.calls.some((c) => c.path.includes("/chapters?"))).toBe(true),
    );
    expect(screen.queryByText("第1章")).toBeNull();

    // 任务成功、章节已写入库；章节查询此时无活动行，不会自己轮询。
    browser.chapters = [chapterRow("c1", 0), chapterRow("c2", 1)];
    browser.tasks = [{ ...browser.tasks[0], state: "succeeded" }];
    await view.queryClient.invalidateQueries({ queryKey: tasksQueryKey("prj_a") });

    await waitFor(() => expect(screen.getAllByText("第1章").length).toBeGreaterThan(0));
  });

  it("F-018: 表头全选勾选全部章节并启用提取事件", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.chapters = [chapterRow("c1", 0), chapterRow("c2", 1), chapterRow("c3", 2)];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Chapters" }));
    fireEvent.click(await screen.findByText("More actions", { selector: "summary" }));
    const extractBtn = await screen.findByRole("button", { name: "Extract events (0)" });
    expect((extractBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows" }));
    const enabled = await screen.findByRole("button", { name: "Extract events (3)" });
    expect((enabled as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rows" }));
    await screen.findByRole("button", { name: "Extract events (0)" });
  });

  it("F-018: 「提取全部未提取章节」只提交已写完且未提取的章节", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.chapters = [
      chapterRow("c1", 0),
      chapterRow("c2", 1, { eventState: "succeeded" }),
      chapterRow("c3", 2, { writeState: "idle" }),
      chapterRow("c4", 3, { eventState: "failed" }),
    ];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Chapters" }));
    fireEvent.click(await screen.findByText("More actions", { selector: "summary" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Extract all unextracted/ }));
    await waitFor(() =>
      expect(browser.calls.some((c) => c.path.endsWith("/chapters/extract"))).toBe(true),
    );
    const call = browser.calls.find((c) => c.path.endsWith("/chapters/extract"));
    expect(call?.body).toEqual({ chapterIds: ["c1", "c4"] });
  });
});

describe("E2E 修复：章节一键顺写排队反馈（2026-10-10）", () => {
  it("全部顺写按钮显示可写数量并提交 all=true", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.chapters = [
      chapterRow("c1", 0),
      chapterRow("c2", 1, { writeState: "idle" }),
      chapterRow("c3", 2, { writeState: "idle" }),
      chapterRow("c4", 3, { writeState: "failed" }),
    ];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Chapters" }));
    fireEvent.click(await screen.findByText("More actions", { selector: "summary" }));
    const writeAll = await screen.findByRole("button", { name: /Write all remaining \(3\)/ });
    expect((writeAll as HTMLButtonElement).disabled).toBe(false);

    apiMock.mockImplementationOnce(async (input, init) => {
      browser.calls.push({
        path: String(input),
        method: ((init as { method?: string } | undefined)?.method ?? "GET") as string,
        body: (init as { json?: Record<string, unknown> } | undefined)?.json,
      });
      return {
        taskIds: ["task_w"],
        createdTaskIds: ["task_w"],
        reusedTaskIds: [],
        deduped: false,
      } as never;
    });
    fireEvent.click(writeAll);
    await waitFor(() =>
      expect(browser.calls.some((c) => c.path.endsWith("/chapters/write"))).toBe(true),
    );
    const call = browser.calls.find((c) => c.path.endsWith("/chapters/write"));
    expect(call?.body).toEqual({ all: true });
    await screen.findByText("Writing started; remaining chapters will queue automatically.");
  });

  it("链式任务活动时显示未入队章节的排队投影", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.chapters = [
      chapterRow("c1", 0, { writeState: "queued" }),
      chapterRow("c2", 1, { writeState: "idle" }),
      chapterRow("c3", 2, { writeState: "idle" }),
      chapterRow("c4", 3, { writeState: "failed" }),
    ];
    browser.tasks = [
      {
        id: "task_chain",
        type: "chapter_writing",
        state: "running",
        relatedObject: { kind: "chapter", id: "c1" },
        payload: { chain: true },
      },
    ];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Chapters" }));
    expect(await screen.findByText("2 chapters queued")).toBeTruthy();
  });
});
function eventRow(id: string, chapterId: string, chapterIndex: number, core: string) {
  return {
    id,
    chapterId,
    chapterTitle: `章${chapterIndex + 1}标题`,
    chapterIndex,
    eventIndex: 0,
    characters: ["甲"],
    coreEvent: core,
    mainPlotRelevance: 5,
    informationDensity: 5,
    estimatedDurationSec: 10,
    emotionalIntensity: 5,
    adaptationValue: 5,
    sourceStart: null,
    sourceEnd: null,
    sourceQuote: "",
    confirmState: "pending",
    confirmedAt: null,
  };
}

async function openEvents() {
  fireEvent.click(await screen.findByRole("button", { name: "Events" }));
}

describe("E2E 修复：事件确认反馈与按章分组（F-016 / F-017）", () => {
  beforeEach(() => {
    browser.novels.prj_a = authoredNovel;
    browser.events = [
      eventRow("e1", "c1", 0, "事件甲"),
      eventRow("e2", "c1", 0, "事件乙"),
      eventRow("e3", "c2", 1, "事件丙"),
    ];
  });

  it("F-016: 单条确认后行内显示已确认徽标，主按钮切为撤销确认并可撤销", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    const row = () => screen.getByText("事件甲").closest("tr") as HTMLElement;
    fireEvent.click(within(row()).getByRole("button", { name: "Confirm event" }));
    await waitFor(() => expect(within(row()).getByText("Confirmed")).toBeTruthy());
    expect(within(row()).queryByRole("button", { name: "Confirm event" })).toBeNull();

    fireEvent.click(within(row()).getByRole("button", { name: "Undo confirmation" }));
    await waitFor(() => expect(within(row()).getByText("Pending")).toBeTruthy());
    expect(browser.calls.filter((c) => c.method === "PATCH").map((c) => c.body?.action)).toEqual([
      "confirm",
      "unreject",
    ]);
  });

  it("F-096: 单条确认、撤销、恢复后各出现简短提示", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    const row = () => screen.getByText("事件甲").closest("tr") as HTMLElement;
    fireEvent.click(within(row()).getByRole("button", { name: "Confirm event" }));
    await waitFor(() => expect(screen.getByText("Event confirmed")).toBeTruthy());
    fireEvent.click(within(row()).getByRole("button", { name: "Undo confirmation" }));
    await waitFor(() => expect(screen.getByText("Confirmation undone")).toBeTruthy());
    fireEvent.click(within(row()).getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reject event" }));
    await waitFor(() => expect(within(row()).getByText("Rejected")).toBeTruthy());
    fireEvent.click(within(row()).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(screen.getByText("Event restored")).toBeTruthy());
  });

  it("F-016: 批量确认后给出成功提示", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    fireEvent.click(screen.getByRole("button", { name: /Confirm selected events/ }));
    await waitFor(() => expect(screen.getByText("3 events confirmed")).toBeTruthy());
  });

  it("F-017: 行内只有一个主操作，其余收进溢出菜单", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    const row = screen.getByText("事件甲").closest("tr") as HTMLElement;
    expect(within(row).queryByRole("button", { name: "Edit event" })).toBeNull();
    expect(within(row).queryByRole("button", { name: "Reject event" })).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Edit event" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Reject event" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Jump to source" })).toBeTruthy();
  });

  it("F-017: 事件按章节分组且分组可折叠", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    const group1 = screen.getByRole("button", { name: /#1 章1标题/ });
    expect(screen.getByRole("button", { name: /#2 章2标题/ })).toBeTruthy();
    expect(group1.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(group1);
    expect(group1.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("事件甲")).toBeNull();
    expect(screen.queryByText("事件乙")).toBeNull();
    expect(screen.getByText("事件丙")).toBeTruthy();
  });

  it("事件确认状态徽标不随表格列宽换行（2026-10-07 事件状态徽章不换行）", async () => {
    renderPage();
    await openEvents();
    await screen.findByText("事件甲");
    const row = screen.getByText("事件甲").closest("tr") as HTMLElement;
    // 状态列被挤压时「已确认/待确认」会折成两行；徽标必须单行呈现（whitespace-nowrap）。
    const badge = within(row).getByText("Pending");
    expect(badge.classList.contains("whitespace-nowrap")).toBe(true);
  });
});

describe("骨架生成期间的来源锁横幅（2026-10-10-生成任务不停止与来源锁定 D-004）", () => {
  it("shows the lock hint while a skeleton task is running", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.tasks = [
      {
        id: "tsk_skel",
        type: "creative_document_generation",
        state: "running",
        payload: { target: "skeleton" },
      },
    ];
    renderPage();
    expect(await screen.findByTestId("skeleton-source-lock-hint")).toBeTruthy();
  });

  it("hides the lock hint when the skeleton task has finished", async () => {
    browser.novels.prj_a = authoredNovel;
    browser.tasks = [
      {
        id: "tsk_skel",
        type: "creative_document_generation",
        state: "succeeded",
        payload: { target: "skeleton" },
      },
    ];
    renderPage();
    await screen.findByRole("button", { name: "Chapters" });
    expect(screen.queryByTestId("skeleton-source-lock-hint")).toBeNull();
  });
});
