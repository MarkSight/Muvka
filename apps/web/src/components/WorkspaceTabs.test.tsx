import { I18nProvider } from "@/lib/i18n/provider";
// @vitest-environment jsdom
/**
 * 工作区未保存草稿的回归守卫：切页签后草稿还在，保存成功才清，保存失败留在编辑态，草稿不跨项目。
 *
 * 为什么用渲染断言：草稿存活是交互态，只有真点页签才看得出来。`vi.mock` 掉 API 与流式订阅，每条用例自己
 * 决定读写的返回（成功 / `version_conflict` / 读失败）。
 * 缓存键与语义：草稿按 `${projectId}:${kind}` 缓存；保存成功清缓存并退出编辑态，读失败显示错误面板而不是
 * 可编辑空文档，草稿永不跨项目。
 * 来源：`docs/designs/2026-09-21-product-review.md` 的 D-008（UI-02）与 D-012。
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceTabs } from "./WorkspaceTabs";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/client/generationStream", () => ({
  isStreaming: (stream?: { status?: string } | null) => stream?.status === "generating",
  useGenerationStream: vi.fn(() => null),
}));
vi.mock("@/components/CreativeDocumentGenerateButton", () => ({
  CreativeDocumentGenerateButton: ({ label }: { label?: string }) => (
    <button type="button">{label ?? "Generate"}</button>
  ),
}));

import { api } from "@/lib/api";
import { useGenerationStream } from "@/lib/client/generationStream";
const apiMock = vi.mocked(api);
const streamMock = vi.mocked(useGenerationStream);

const TABS = [
  { kind: "skeleton", label: "Skeleton" },
  { kind: "strategy", label: "Strategy" },
];

describe("WorkspaceTabs segment reading (2026-10-11 D-003/D-005)", () => {
  beforeEach(() => {
    apiMock.mockReset();
    streamMock.mockReturnValue(null);
    apiMock.mockImplementation((input: string) =>
      Promise.resolve(
        input.endsWith("/tasks")
          ? { tasks: [] }
          : {
              workspace: {
                id: "s",
                kind: "skeleton",
                version: 4,
                content: "## First analysis\n\nFIRST_BODY\n\n## Second analysis\n\nSECOND_BODY",
              },
            },
      ),
    );
  });
  afterEach(cleanup);

  it("opens one saved segment and preserves full-document editing", async () => {
    renderTabs();
    fireEvent.click(await screen.findByRole("button", { name: /Second analysis/ }));
    expect(screen.getByText("SECOND_BODY")).toBeTruthy();
    expect(screen.queryByText("FIRST_BODY")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = await screen.findByRole("textbox");
    expect((editor as HTMLTextAreaElement).value).toContain("FIRST_BODY");
    expect((editor as HTMLTextAreaElement).value).toContain("SECOND_BODY");
  });

  it("keeps a full-document draft across tab switches when saving a segmented document fails", async () => {
    const reads = apiMock.getMockImplementation();
    apiMock.mockImplementation((input: string, init?: RequestInit) =>
      init?.method === "PUT"
        ? Promise.reject(new Error("version_conflict"))
        : (reads?.(input) ?? Promise.resolve({ workspace: null })),
    );
    renderTabs();
    await enterEditAndType("## Changed section\n\nUNSAVED_BODY");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(apiMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    expect(((await screen.findByRole("textbox")) as HTMLTextAreaElement).value).toContain(
      "UNSAVED_BODY",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: /First analysis/ })).toBeTruthy();
    expect(screen.queryByText("UNSAVED_BODY")).toBeNull();
  });

  it("lets readers select a saved segment while the next segment streams", async () => {
    streamMock.mockReturnValue({
      text: "## First analysis\n\nFIRST_BODY\n\n## Second analysis\n\nSECOND_BODY",
      items: [],
      status: "generating",
      live: {
        preview: "THIRD_LIVE_BODY",
        reasoning: "Actual reasoning",
        stage: { kind: "source", position: 3, total: 84, saved: 2, state: "writing" },
      },
    });
    renderTabs();
    fireEvent.click(await screen.findByRole("button", { name: /Second analysis/ }));
    expect(screen.getByText("SECOND_BODY")).toBeTruthy();
    expect(screen.queryByText("THIRD_LIVE_BODY")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Current stage/ }));
    expect(screen.getByText("THIRD_LIVE_BODY")).toBeTruthy();
    expect(screen.queryByText("SECOND_BODY")).toBeNull();
  });

  it("refreshes saved entries during an active task without waiting for completion", async () => {
    let reads = 0;
    apiMock.mockImplementation((input: string) => {
      if (input.endsWith("/tasks"))
        return Promise.resolve({
          tasks: [
            {
              id: "task",
              type: "creative_document_generation",
              state: "running",
              payload: { target: "skeleton" },
            },
          ],
        });
      reads += 1;
      return Promise.resolve({
        workspace: {
          id: "s",
          kind: "skeleton",
          version: reads,
          content:
            reads === 1 ? "## One\n\nFIRST_BODY" : "## One\n\nFIRST_BODY\n\n## Two\n\nSECOND_BODY",
        },
      });
    });
    renderTabs();
    await screen.findByRole("button", { name: "1 One" });
    expect(await screen.findByRole("button", { name: "2 Two" }, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText("FIRST_BODY")).toBeTruthy();
    expect(screen.queryByText("SECOND_BODY")).toBeNull();
  });
});

function renderTabs(projectId = "prj_1") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceTabs projectId={projectId} tabs={TABS} />
    </QueryClientProvider>,
  );
}

function textboxValue(): string | undefined {
  return (screen.queryByRole("textbox") as HTMLTextAreaElement | null)?.value;
}

async function enterEditAndType(text: string) {
  await screen.findByRole("button", { name: "Edit" });
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const textarea = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text } });
  expect(textarea.value).toBe(text);
}

/**
 * 来源锁提示的三语逐语言断言（2026-10-10 产品决策）：锁只挡来源修改，不锁页面查看。
 * en 用例在上面的 hint 用例覆盖（默认 locale = en）；这里补 zh / ja 的可见文本断言。
 */
function renderTabsWithLocale(locale: "zh" | "ja", tasks: unknown) {
  window.localStorage.setItem("mal_locale", locale);
  apiMock.mockImplementation((input: string) => {
    if (typeof input === "string" && input.endsWith("/tasks")) {
      return Promise.resolve({ tasks });
    }
    return Promise.resolve({
      workspace: { id: "s", kind: "skeleton", content: "Saved", version: 1 },
    });
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <WorkspaceTabs projectId="prj_1" tabs={TABS} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspaceTabs unsaved draft protection (D-008)", () => {
  beforeEach(() => {
    apiMock.mockReset();
    streamMock.mockReturnValue(null);
    apiMock.mockResolvedValue({ workspace: null });
  });

  afterEach(() => {
    cleanup();
  });

  it.each(["dark", "light"])(
    "%s: first saved stage is not needed for realtime document and reasoning",
    async (theme) => {
      document.documentElement.dataset.theme = theme;
      streamMock.mockReturnValue({
        text: "已保存第一段",
        items: [],
        status: "generating",
        live: {
          preview: "第二段正在逐字出现",
          reasoning: "模型已提供的推理片段",
          stage: { kind: "episodes", episodes: [2, 3], position: 3, total: 5, state: "writing" },
        },
      });
      renderTabs();
      expect(await screen.findByText(/第二段正在逐字出现/)).toBeTruthy();
      expect(screen.getAllByText(/已保存第一段/)).toHaveLength(1);
      expect(screen.getByText("模型已提供的推理片段")).toBeTruthy();
      expect(screen.getByText("Writing episodes 2–3")).toBeTruthy();
      expect(screen.getByText("Reasoning")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
      delete document.documentElement.dataset.theme;
    },
  );

  it.each(["dark", "light"])(
    "%s: saved partial skeleton shows continue and durable progress",
    async (theme) => {
      document.documentElement.dataset.theme = theme;
      apiMock.mockResolvedValue({
        workspace: {
          id: "s",
          kind: "skeleton",
          content: "Saved segment",
          version: 2,
          structured: {
            skeletonGeneration: {
              format: "skeleton-generation-v1",
              completed: false,
              steps: [{ key: "source:0" }],
              total: 5,
            },
          },
        },
      });
      renderTabs();
      expect(await screen.findByRole("button", { name: "Continue generating" })).toBeTruthy();
      expect(screen.getByText(/Saved 1\/5 stages/)).toBeTruthy();
      cleanup();
      apiMock.mockResolvedValue({
        workspace: {
          id: "s",
          kind: "skeleton",
          content: "Complete skeleton",
          version: 3,
          structured: {
            skeletonGeneration: {
              format: "skeleton-generation-v1",
              completed: true,
              steps: [],
              total: 5,
            },
          },
        },
      });
      renderTabs();
      await screen.findByRole("button", { name: "Edit" });
      expect(screen.queryByRole("button", { name: "Continue generating" })).toBeNull();
      delete document.documentElement.dataset.theme;
    },
  );

  it("keeps an unsaved draft when switching tabs and back", async () => {
    renderTabs();
    await enterEditAndType("unique-draft-text-42");

    // 切到另一个页签再切回来，草稿还在。
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    expect(await screen.findByRole("textbox")).toHaveProperty("value", "unique-draft-text-42");
  });

  it("clears the cached draft after a successful save (dirty cleared)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && init?.method === "PUT") {
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    await enterEditAndType("saved-draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // 保存成功后编辑器退出编辑态。
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    // 再切走切回，不会把已保存的草稿翻出来。
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps the draft in edit mode when the save fails (version conflict keeps draft)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && init?.method === "PUT") {
        return Promise.reject(new Error("version_conflict"));
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    await enterEditAndType("conflicted-draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // 保存失败：仍在编辑态，草稿完整。
    await waitFor(() => expect(textboxValue()).toBe("conflicted-draft"));
    // 切走再切回仍然恢复草稿。
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    expect(((await screen.findByRole("textbox")) as HTMLTextAreaElement).value).toBe(
      "conflicted-draft",
    );
  });

  it("drafts never cross projects (projectId+kind keying)", async () => {
    const first = renderTabs("prj_1");
    await enterEditAndType("prj-one-draft");
    first.unmount();

    renderTabs("prj_2");
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("a failed document read shows an error with retry — never an editable empty doc (D-012)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && input.includes("/workspaces/") && !init?.method) {
        return Promise.reject(new Error("read failed"));
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    // 错误面板顶替编辑器：没有编辑按钮，也没有生成入口。
    const errorPanel = await screen.findByTestId("workspace-load-error");
    expect(errorPanel.getAttribute("role")).toBe("alert");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    // 重试成功，编辑器重新挂载。
    apiMock.mockImplementation((input: string) =>
      Promise.resolve(
        typeof input === "string" && input.includes("/workspaces/") ? { workspace: null } : {},
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.queryByTestId("workspace-load-error")).toBeNull();
  });
});

/*
 * 视觉规范 §5.5 Tab 与分段控件：页面级 tab（`WorkspaceTabs`）是 pill tab——激活态用 `.tab-active`
 * （底色 `--mal-chip`、文字 `--mal-text-heading`），未激活透明加 `--mal-text-secondary`，且不用底边
 * 下划线表达激活（存量下划线样式已迁移）。§5.1：pill 圆角固定 `rounded-full`，不得退回 `rounded-md`。
 * 来源：`docs/design-rules/DESIGN.md`。
 */
describe("WorkspaceTabs pill tab（§5.5 / §5.1）", () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockResolvedValue({ workspace: null });
  });

  afterEach(() => {
    cleanup();
  });

  function tabElements(): HTMLElement[] {
    return TABS.map((tab) => screen.getByRole("button", { name: tab.label }));
  }

  it("激活 tab 用 .tab-active，其余 tab 不激活，且都是 pill 形状", async () => {
    renderTabs();
    await screen.findByRole("button", { name: "Edit" });

    const [skeleton, strategy] = tabElements() as [HTMLElement, HTMLElement];
    // 首个 tab 默认激活。
    expect(skeleton.className).toContain("tab-active");
    expect(strategy.className).not.toContain("tab-active");
    // 两个 tab 都是 pill（§5.1 pill 档）。
    expect(skeleton.className).toContain("rounded-full");
    expect(strategy.className).toContain("rounded-full");
    // 不得使用禁止的 rounded-md / 下划线激活语言。
    expect(skeleton.className).not.toContain("rounded-md");
    expect(strategy.className).not.toContain("rounded-md");
  });

  it("切换 tab 后激活态转移，且不使用底边下划线表达激活", async () => {
    renderTabs();
    await screen.findByRole("button", { name: "Edit" });

    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    const [skeleton, strategy] = tabElements() as [HTMLElement, HTMLElement];
    expect(strategy.className).toContain("tab-active");
    expect(skeleton.className).not.toContain("tab-active");
    // §5.5：不用底边下划线（border-b / underline）表达激活。
    expect(strategy.className).not.toContain("border-b");
    expect(strategy.className).not.toContain("underline");
  });
});

describe("WorkspaceTabs skeleton task refresh", () => {
  afterEach(() => {
    cleanup();
  });

  it("invalidates the workspace query after the skeleton task succeeds", async () => {
    let taskState = "running";
    let workspaceFetches = 0;
    let taskFetches = 0;
    apiMock.mockReset();
    apiMock.mockImplementation((input: string) => {
      if (input.endsWith("/tasks")) {
        taskFetches += 1;
        return Promise.resolve({
          tasks: [
            {
              id: "t1",
              type: "creative_document_generation",
              state: taskState,
              payload: { target: "skeleton" },
            },
          ],
        });
      }
      workspaceFetches += 1;
      return Promise.resolve({ workspace: null });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <WorkspaceTabs projectId="prj_1" tabs={TABS} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(workspaceFetches).toBe(1));
    await waitFor(() => expect(taskFetches).toBe(1));
    // 等任务快照进入查询缓存（hook 的 effect 随该次渲染提交）后再翻转状态，不用固定时长等待。
    await waitFor(() => expect(queryClient.getQueryData(["tasks", "prj_1"])).toBeTruthy());
    taskState = "succeeded";
    await queryClient.invalidateQueries({ queryKey: ["tasks", "prj_1"] });
    await waitFor(() => expect(workspaceFetches).toBe(2));
  });
});

describe("WorkspaceTabs skeleton source lock hint (2026-10-10-生成任务不停止与来源锁定 D-004)", () => {
  beforeEach(() => {
    cleanup();
  });

  it("shows the lock hint while a skeleton task is active", async () => {
    apiMock.mockImplementation((input: string) => {
      if (typeof input === "string" && input.endsWith("/tasks")) {
        return Promise.resolve({
          tasks: [
            {
              id: "t1",
              type: "creative_document_generation",
              state: "running",
              payload: { target: "skeleton" },
            },
          ],
        });
      }
      return Promise.resolve({
        workspace: { id: "s", kind: "skeleton", content: "Saved", version: 1 },
      });
    });
    renderTabs();
    const hint = await screen.findByTestId("skeleton-source-lock-hint");
    // 语义回归（产品决策）：锁只挡来源修改，不锁页面——提示必须写明仍可查看。
    expect(hint.textContent).toMatch(/can't be modified/i);
    expect(hint.textContent).toMatch(/still view/i);
  });

  it("hides the lock hint once the skeleton task is finished", async () => {
    apiMock.mockImplementation((input: string) => {
      if (typeof input === "string" && input.endsWith("/tasks")) {
        return Promise.resolve({
          tasks: [
            {
              id: "t1",
              type: "creative_document_generation",
              state: "succeeded",
              payload: { target: "skeleton" },
            },
          ],
        });
      }
      return Promise.resolve({
        workspace: { id: "s", kind: "skeleton", content: "Saved", version: 1 },
      });
    });
    renderTabs();
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByTestId("skeleton-source-lock-hint")).toBeNull();
  });

  it("lock hint states viewing stays available in zh and ja", async () => {
    const activeTask = [
      {
        id: "t1",
        type: "creative_document_generation",
        state: "running",
        payload: { target: "skeleton" },
      },
    ];
    const zh = renderTabsWithLocale("zh", activeTask);
    const zhHint = await screen.findByTestId("skeleton-source-lock-hint");
    await waitFor(() => expect(zhHint.textContent).toContain("仍可查看"));
    zh.unmount();
    cleanup();

    const ja = renderTabsWithLocale("ja", activeTask);
    const jaHint = await screen.findByTestId("skeleton-source-lock-hint");
    await waitFor(() => expect(jaHint.textContent).toContain("閲覧"));
    ja.unmount();
    cleanup();
    window.localStorage.removeItem("mal_locale");
  });
});
