import "@testing-library/jest-dom/vitest";
import { api } from "@/lib/api";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PromoBatchPage from "./page";

const context = vi.hoisted(() => ({ locale: "en" as "en" | "zh" | "ja", projectId: "project-1" }));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: DICTIONARIES[context.locale] }) }));
vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: context.projectId }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

type BatchRow = { id: string; name: string | null; state: string };
type RequestOptions = RequestInit & { json?: unknown };
let batches: BatchRow[];
let tasks: ReturnType<typeof task>[];
let details: Record<string, unknown>;
let respond: (path: string, options?: RequestOptions) => unknown | Promise<unknown>;
let client: QueryClient;
const root = "/api/projects/project-1";

function task(id: string, state: string) {
  return {
    id,
    state,
    description: id,
    type: "video_generation",
    model: null,
    startTime: null,
    failureReason: state === "failed" ? "upstream_timeout" : null,
    retryCount: 0,
    maxRetries: 2,
    payload: {},
    createdAt: 1,
    relatedObject: null,
  };
}

function detail(id: string, planned: number) {
  return {
    view: {
      batch: { id },
      clips: [
        {
          clipId: `${id}-clip`,
          scriptEpisodeId: null,
          stages: {
            video: {
              state: "failed",
              taskId: `${id}-video`,
              failureReason: "upstream_timeout",
              retryCount: 0,
              maxRetries: 2,
              createdAt: null,
            },
          },
        },
      ],
    },
    reconciliation: {
      batchId: id,
      planned,
      succeeded: 0,
      running: 0,
      blocked: { total: 0, byReason: {} },
      passedGate: 0,
      lowConfidenceFeatureCards: 0,
      syntheticGameplayProofRatio: 0,
      variantAxis: null,
      seed: null,
      items: [],
    },
  };
}

function defaultResponse(path: string, options?: RequestOptions): unknown {
  if (path === `${root}/batches` && options?.method === "POST") {
    batches = [{ id: "created-batch", name: "New recipe", state: "running" }, ...batches];
    details["created-batch"] = detail("created-batch", 3);
    return { batchId: "created-batch" };
  }
  if (options?.method === "POST") return { ok: true };
  if (path === `${root}/batches`) return { batches };
  if (path === `${root}/tasks`) return { tasks };
  if (path.startsWith(`${root}/batches?batchId=`)) {
    const id = decodeURIComponent(path.slice(`${root}/batches?batchId=`.length));
    return details[id] ?? null;
  }
  throw new Error(`Unexpected request: ${path}`);
}

function mount() {
  return render(
    <QueryClientProvider client={client}>
      <PromoBatchPage />
    </QueryClientProvider>,
  );
}

async function ready() {
  await screen.findByRole("tablist");
}

function switchTo(label: string) {
  fireEvent.click(screen.getByRole("tab", { name: label }));
}

function navigateTo(hash: string) {
  act(() => {
    window.history.replaceState(null, "", `/p/project-1/promo_batch${hash}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

beforeEach(() => {
  context.locale = "en";
  context.projectId = "project-1";
  window.history.replaceState(null, "", "/p/project-1/promo_batch");
  batches = [
    { id: "alpha", name: "Alpha", state: "running" },
    { id: "beta", name: null, state: "stopped" },
  ];
  tasks = [
    task("ordinary-task", "failed"),
    { ...task("agent-task", "running"), type: "agent_tool" },
  ];
  details = { alpha: detail("alpha", 2), beta: detail("beta", 7) };
  respond = defaultResponse;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(
    async <T,>(path: string, options?: RequestOptions): Promise<T> =>
      (await respond(path, options)) as T,
  );
});

afterEach(() => {
  cleanup();
  client.clear();
});

describe("宣发批量工作区", () => {
  it("默认选中的批次不受新批次插入影响，列表按钮可以选择其他批次", async () => {
    mount();
    await ready();
    await waitFor(() =>
      expect(screen.getByTestId("promo-reconciliation-planned")).toHaveTextContent("2"),
    );
    batches = [{ id: "newest", name: "Newest", state: "pending" }, ...batches];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    expect(screen.getByTestId("promo-batch-select")).toHaveValue("alpha");
    fireEvent.click(
      within(screen.getByTestId("promo-batch-list")).getByRole("button", { name: /beta/ }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("promo-reconciliation-planned")).toHaveTextContent("7"),
    );
    expect(screen.getByTestId("promo-batch-select")).toHaveValue("beta");
  });

  it("列表加载错误可以重试，权限错误不会被当成可创建的空项目", async () => {
    respond = (path, options) => {
      if (path === `${root}/batches`) throw new Error("network_unreachable");
      return defaultResponse(path, options);
    };
    mount();
    expect(await screen.findByTestId("promo-batch-state")).toHaveTextContent(
      DICTIONARIES.en.promoBatchErrorMessage,
    );
    expect(screen.queryByTestId("promo-loop-submit")).toBeNull();
    respond = defaultResponse;
    fireEvent.click(screen.getByRole("button", { name: DICTIONARIES.en.retry }));
    await ready();
    respond = (path, options) => {
      if (path === `${root}/batches`) throw new Error("forbidden");
      return defaultResponse(path, options);
    };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    expect(await screen.findByTestId("promo-batch-state")).toHaveTextContent(
      DICTIONARIES.en.promoBatchDeniedMessage,
    );
    expect(screen.queryByTestId("promo-loop-submit")).toBeNull();
  });

  it("选择历史批次后使用对应详情，列表刷新不抢回选择，删除所选批次后回到可用项", async () => {
    mount();
    await ready();
    await waitFor(() =>
      expect(screen.getByTestId("promo-reconciliation-planned")).toHaveTextContent("2"),
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Selected · Batches" }), {
      target: { value: "beta" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("promo-reconciliation-planned")).toHaveTextContent("7"),
    );
    expect(
      within(screen.getByTestId("promo-batch-selection")).getByRole("button", { name: "Resume" }),
    ).toBeVisible();

    batches = [{ id: "newest", name: "Newest", state: "pending" }, ...batches];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    expect(screen.getByTestId("promo-batch-select")).toHaveValue("beta");
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    expect(screen.getByTestId("promo-batch-clip-beta-clip")).toBeVisible();
    expect(screen.queryByTestId("promo-batch-clip-alpha-clip")).toBeNull();

    batches = batches.filter((batch) => batch.id !== "beta");
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    await waitFor(() => expect(screen.getByTestId("promo-batch-select")).toHaveValue("newest"));
    expect(screen.queryByTestId("promo-batch-clip-beta-clip")).toBeNull();
  });

  it("四个工作区可用方向键、Home、End和空格切换，保留表单及高级设置", async () => {
    mount();
    await ready();
    const batchTab = screen.getByRole("tab", { name: "Batches" });
    batchTab.focus();
    fireEvent.keyDown(batchTab, { key: "ArrowRight" });
    const recipeTab = screen.getByRole("tab", { name: DICTIONARIES.en.promoLoopRecipeTitle });
    expect(recipeTab).toHaveFocus();
    expect(recipeTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.change(screen.getByTestId("promo-loop-name"), {
      target: { value: "Keep this draft" },
    });
    const advanced = screen.getByText(DICTIONARIES.en.advanced).closest("details");
    advanced?.setAttribute("open", "");
    fireEvent.keyDown(recipeTab, { key: "End" });
    const tasksTab = screen.getByRole("tab", { name: DICTIONARIES.en.tasks });
    expect(tasksTab).toHaveFocus();
    expect(screen.getByTestId("promo-project-tasks")).toBeVisible();
    expect(screen.getByTestId("promo-loop-name")).not.toBeVisible();
    fireEvent.keyDown(tasksTab, { key: "Home" });
    expect(batchTab).toHaveFocus();
    fireEvent.keyDown(batchTab, { key: "ArrowLeft" });
    expect(tasksTab).toHaveFocus();
    fireEvent.keyDown(recipeTab, { key: " " });
    expect(screen.getByTestId("promo-loop-name")).toHaveValue("Keep this draft");
    expect(advanced).toHaveAttribute("open");
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "POST"),
    ).toHaveLength(0);
  });

  it.each([
    ["promo-batch-list", "promoBatchListTitle"],
    ["promo-loop-recipe", "promoLoopRecipeTitle"],
    ["promo-batch-stage-matrix", "promoMatrixTitle"],
    ["promo-project-tasks", "tasks"],
    ["promo-loop-reconciliation", "promoBatchListTitle"],
  ] as const)("首次打开 #%s 会显示并聚焦对应区域", async (anchor, label) => {
    window.history.replaceState(null, "", `/p/project-1/promo_batch#${anchor}`);
    mount();
    await ready();
    expect(screen.getByRole("tab", { name: DICTIONARIES.en[label] })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() => expect(document.getElementById(anchor)).toHaveFocus());
    expect(document.getElementById(anchor)).toBeVisible();
  });

  it("响应后续锚点变化、浏览器后退和前进，保留原规划入口", async () => {
    mount();
    await ready();
    expect(screen.getByTestId("promo-batch-create")).toHaveAttribute(
      "href",
      "/p/project-1/script#clip-plan",
    );
    navigateTo("#promo-loop-recipe");
    switchTo(DICTIONARIES.en.tasks);
    expect(window.location.hash).toBe("#promo-project-tasks");
    act(() => window.history.back());
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: DICTIONARIES.en.promoLoopRecipeTitle }),
      ).toHaveAttribute("aria-selected", "true"),
    );
    act(() => window.history.forward());
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: DICTIONARIES.en.tasks })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    navigateTo("");
    expect(screen.getByRole("tab", { name: "Batches" })).toHaveAttribute("aria-selected", "true");
  });

  it("空项目默认显示配方，其他空工作区可返回创建，成功后选中新批次", async () => {
    batches = [];
    tasks = [];
    mount();
    await ready();
    expect(screen.getByTestId("promo-loop-submit")).toBeVisible();
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    fireEvent.click(
      within(screen.getByRole("tabpanel")).getByRole("button", {
        name: DICTIONARIES.en.promoBatchCreateNew,
      }),
    );
    fireEvent.change(screen.getByTestId("promo-loop-name"), { target: { value: "New recipe" } });
    fireEvent.change(screen.getByTestId("promo-loop-count"), { target: { value: "3" } });
    fireEvent.click(screen.getByTestId("promo-loop-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("promo-batch-select")).toHaveValue("created-batch"),
    );
    expect(screen.getByRole("tab", { name: "Batches" })).toHaveAttribute("aria-selected", "true");
    expect(api).toHaveBeenCalledWith(
      `${root}/batches`,
      expect.objectContaining({
        method: "POST",
        json: expect.objectContaining({ name: "New recipe", mode: "generate", generateCount: 3 }),
      }),
    );
  });

  it("创建失败保留草稿并可重试，请求期间禁用提交", async () => {
    batches = [];
    let rejectCreate: (error: Error) => void = () => {};
    const pending = new Promise((_, reject) => {
      rejectCreate = reject;
    });
    respond = (path, options) =>
      options?.method === "POST" ? pending : defaultResponse(path, options);
    mount();
    await ready();
    fireEvent.change(screen.getByTestId("promo-loop-name"), { target: { value: "Saved draft" } });
    fireEvent.click(screen.getByTestId("promo-loop-submit"));
    await waitFor(() => expect(screen.getByTestId("promo-loop-submit")).toBeDisabled());
    await act(async () => rejectCreate(new Error("network_unreachable")));
    expect(await screen.findByRole("alert")).toHaveTextContent("network_unreachable");
    expect(screen.getByTestId("promo-loop-name")).toHaveValue("Saved draft");
    respond = defaultResponse;
    fireEvent.click(screen.getByTestId("promo-loop-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("promo-batch-select")).toHaveValue("created-batch"),
    );
  });

  it("详情加载和失败只影响当前批次，仍能选择其他批次和编辑配方", async () => {
    let rejectDetail: (error: Error) => void = () => {};
    const pending = new Promise((_, reject) => {
      rejectDetail = reject;
    });
    respond = (path, options) =>
      path.endsWith("batchId=beta") ? pending : defaultResponse(path, options);
    mount();
    await ready();
    fireEvent.change(screen.getByTestId("promo-batch-select"), { target: { value: "beta" } });
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    expect(screen.queryByTestId("promo-batch-clip-alpha-clip")).toBeNull();
    switchTo(DICTIONARIES.en.promoLoopRecipeTitle);
    expect(screen.getByTestId("promo-loop-submit")).toBeVisible();
    await act(async () => rejectDetail(new Error("network_unreachable")));
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      DICTIONARIES.en.promoBatchErrorMessage,
    );
    respond = defaultResponse;
    fireEvent.click(
      within(screen.getByRole("tabpanel")).getByRole("button", { name: DICTIONARIES.en.retry }),
    );
    expect(await screen.findByTestId("promo-batch-clip-beta-clip")).toBeVisible();
  });

  it("旧接口405仍可创建，旧详情缺少对账及部分阶段时仍可查看矩阵", async () => {
    respond = (path, options) => {
      if (path === `${root}/batches`) throw new Error("request_failed_405");
      return defaultResponse(path, options);
    };
    const view = mount();
    await ready();
    expect(screen.getByTestId("promo-loop-submit")).toBeVisible();
    respond = defaultResponse;
    details.alpha = {
      view: {
        batch: { id: "alpha" },
        clips: [{ clipId: "old-clip", stages: {} }, ...detail("alpha", 2).view.clips],
      },
    };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    await waitFor(() => expect(screen.getByTestId("promo-batch-select")).toHaveValue("alpha"));
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    expect(await screen.findByTestId("promo-batch-cell-old-clip-video")).toHaveTextContent("—");
    expect(screen.getByTestId("promo-batch-cell-alpha-clip-video")).toHaveTextContent(
      DICTIONARIES.en.queueRetry,
    );
    respond = (path, options) => {
      if (path.endsWith("batchId=beta")) throw new Error("request_failed_404");
      return defaultResponse(path, options);
    };
    fireEvent.change(screen.getByTestId("promo-batch-select"), { target: { value: "beta" } });
    expect(await screen.findByText(DICTIONARIES.en.promoMatrixEmpty)).toBeVisible();
    expect(screen.getByTestId("promo-batch-select")).toHaveValue("beta");
    view.unmount();
  });

  it("切换项目时不沿用上一个项目的配方或选中批次", async () => {
    const view = mount();
    await ready();
    switchTo(DICTIONARIES.en.promoLoopRecipeTitle);
    fireEvent.change(screen.getByTestId("promo-loop-name"), {
      target: { value: "Project one draft" },
    });
    respond = (path, options) => {
      if (path === "/api/projects/project-2/batches") return { batches: [] };
      if (path === "/api/projects/project-2/tasks") return { tasks: [] };
      return defaultResponse(path, options);
    };
    context.projectId = "project-2";
    window.history.replaceState(null, "", "/p/project-2/promo_batch#promo-loop-recipe");
    view.rerender(
      <QueryClientProvider client={client}>
        <PromoBatchPage />
      </QueryClientProvider>,
    );
    await ready();
    expect(screen.getByTestId("promo-loop-name")).toHaveValue(DICTIONARIES.en.promoLoopNameDefault);
    expect(screen.queryByTestId("promo-batch-select")).toBeNull();
  });

  it("原批次操作与单格、项目任务操作仍发送对应对象，全部项目任务可见", async () => {
    mount();
    await ready();
    const selection = screen.getByTestId("promo-batch-selection");
    fireEvent.click(within(selection).getByRole("button", { name: DICTIONARIES.en.stop }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/batches/alpha/stop`, { method: "POST" }),
    );
    fireEvent.change(screen.getByTestId("promo-batch-select"), { target: { value: "beta" } });
    await waitFor(() =>
      expect(within(selection).getByRole("button", { name: "Resume" })).toBeEnabled(),
    );
    fireEvent.click(within(selection).getByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/batches/beta/resume`, { method: "POST" }),
    );
    batches = batches.map((batch) =>
      batch.id === "beta" ? { ...batch, state: "completed_with_failures" } : batch,
    );
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["promo-batches", "project-1"] });
    });
    fireEvent.click(await screen.findByTestId("promo-batch-retry-failed-beta"));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/batches/beta/retry-failed`, { method: "POST" }),
    );
    switchTo(DICTIONARIES.en.promoMatrixTitle);
    const cell = await screen.findByTestId("promo-batch-cell-beta-clip-video");
    fireEvent.click(within(cell).getByRole("button"));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/tasks/beta-video/retry`, { method: "POST" }),
    );
    switchTo(DICTIONARIES.en.tasks);
    const table = screen.getByTestId("promo-project-tasks");
    expect(within(table).getByText("ordinary-task")).toBeVisible();
    expect(within(table).getByText("agent-task")).toBeVisible();
    await waitFor(() =>
      expect(within(table).getByRole("button", { name: DICTIONARIES.en.queueRetry })).toBeEnabled(),
    );
    fireEvent.click(within(table).getByRole("button", { name: DICTIONARIES.en.queueRetry }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/tasks/ordinary-task/retry`, { method: "POST" }),
    );
    fireEvent.click(within(table).getByRole("button", { name: DICTIONARIES.en.stop }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(`${root}/tasks/agent-task/cancel`, { method: "POST" }),
    );
  });

  it.each(["en", "zh", "ja"] as const)("%s工作区使用已有译文", async (locale) => {
    context.locale = locale;
    batches = [];
    tasks = [];
    mount();
    await ready();
    const t = DICTIONARIES[locale];
    for (const name of [
      t.promoBatchListTitle,
      t.promoLoopRecipeTitle,
      t.promoMatrixTitle,
      t.tasks,
    ]) {
      expect(screen.getByRole("tab", { name })).toBeVisible();
    }
    expect(screen.getByRole("button", { name: t.promoLoopSubmit })).toBeVisible();
    switchTo(t.tasks);
    expect(screen.getByText(t.promoProjectTasksEmptyTitle)).toBeVisible();
  });
});
