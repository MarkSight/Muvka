import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 分镜表「生成图片」提交路径的验收（T-E05-F01-024：F-055 / F-052 / F-053 / F-049）。
 *
 * 渲染真实的制作页分镜表页签，只 mock 网络层、i18n、路由与几个与本路径无关的重型子组件，
 * 这样才能复现「409 `continuity_confirmation_required` 后确认框不出现」这类需要真实 hook
 * 时序的问题。回归来源：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。守护的契约：
 *  - 409 后弹出确认框；确认后第二次请求带 `confirmed: true`；取消则不再请求，且给出可见提示。
 *  - 「生成所选图片（N）」一次提交全部所选，不再按 4 个分批要求多次点击。
 *  - 禁用的配音按钮有 title 说明原因；提示词失败的镜头行内高亮并提供「重试此镜」。
 *  - 时长列的浮点秒数先取整到 0.1s 并截断，完整原值留在 title（2026-10-20 修复）。
 */

const harness = vi.hoisted(() => ({
  posts: [] as Array<{ path: string; json: Record<string, unknown> }>,
  /** 依次消费的 storyboards/generate 响应；耗尽后返回成功。 */
  generateResponses: [] as Array<{ error: string } | { ok: true }>,
  storyboards: [] as Array<Record<string, unknown>>,
  tasks: [] as Array<Record<string, unknown>>,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useSearchParams: () => new URLSearchParams("tab=storyboard_table"),
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en, setLocale: vi.fn() }) };
});

vi.mock("@/lib/api", () => ({
  requestJson: vi.fn(
    async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
      harness.posts.push({ path, json: init?.json ?? {} });
      const next = harness.generateResponses.shift() ?? { ok: true };
      if ("error" in next)
        return {
          ok: false,
          failure: {
            status: 409,
            body: {
              error: next.error,
              failures: [
                {
                  code: next.error,
                  details: {
                    episodeId: "e1",
                    confirmationWarnings: [{ code: "continuity_clothing_unverifiable" }],
                  },
                },
              ],
            },
          },
        };
      return { ok: true, data: { taskIds: ["t1"], createdTaskIds: ["t1"], failures: [] } };
    },
  ),
  api: vi.fn(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method === "POST") {
      harness.posts.push({ path, json: init.json ?? {} });
      return { taskIds: [], failures: [] };
    }
    if (path.endsWith("/workflow/todo")) return { kinds: [] };
    if (path.endsWith("/workflow/session")) return { anchor: null, trackModeByEpisode: {} };
    if (path.includes("/episodes")) {
      return { episodes: [{ id: "e1", episode: 1, name: "Pilot" }] };
    }
    if (path.includes("/storyboards?")) {
      return { storyboards: harness.storyboards, storyboardAssets: [], mediaCandidates: [] };
    }
    if (path.includes("/assets?")) return { assets: [], derivedAssets: [] };
    if (path.endsWith("/tasks")) return { tasks: harness.tasks };
    if (path === "/api/projects/p1") return { project: { projectType: "series" } };
    return {};
  }),
}));

vi.mock("@/components/MediaPreview", () => ({
  MediaPreview: () => null,
  resolveMediaSrc: (_projectId: string, src: string) => src,
  useProjectRatio: () => "9:16",
}));
vi.mock("@/components/ContinuityPanel", () => ({ ContinuityPanel: () => null }));
vi.mock("@/components/production/VisualContinuityPanel", () => ({
  VisualContinuityPanel: ({ kind }: { kind: string }) => <div data-testid={`vcp-${kind}`} />,
}));
vi.mock("@/components/production/EpisodeRevisionHistory", () => ({
  EpisodeRevisionHistory: () => null,
}));
vi.mock("@/components/production/ReviewAnnotations", () => ({ ReviewAnnotations: () => null }));
vi.mock("@/components/workflow/WorkspaceSupport", () => ({ WorkspaceAuxiliary: () => null }));
vi.mock("@/components/agent/AgentSurfaceContext", () => ({
  useAgentSurfaceOverrides: () => undefined,
}));
vi.mock("@/lib/client/generationStream", () => ({
  isStreaming: () => false,
  useGenerationStream: () => undefined,
  useGenerationStreamsByPrefix: () => [],
}));

import ProductionPage from "./page";

function row(index: number, extra: Record<string, unknown> = {}) {
  return {
    id: `s${index}`,
    sceneNo: 1,
    order: index,
    durationSec: 3,
    trackId: null,
    visualPrompt: `prompt ${index}`,
    videoDesc: {},
    imagePath: null,
    generationState: "idle",
    subtitle: "",
    audioPath: null,
    audioState: "idle",
    ...extra,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProductionPage />
    </QueryClientProvider>,
  );
}

const generatePosts = () => harness.posts.filter((p) => p.path.endsWith("/storyboards/generate"));

describe("storyboard table image generation", () => {
  beforeEach(() => {
    window.localStorage.clear();
    harness.posts = [];
    harness.generateResponses = [];
    harness.storyboards = Array.from({ length: 9 }, (_, i) => row(i));
    harness.tasks = [];
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("keeps a fractional shot duration inside its fixed column", async () => {
    // 5.166666666666667 是模型按总时长均分时写出的真实浮点值；直接渲染会画到「景别」列上。
    harness.storyboards = [row(0, { durationSec: 5.166666666666667 })];
    renderPage();
    const label = await screen.findByText("5.2s");
    expect(label).toHaveAttribute("title", "5.166666666666667s");
    expect(label).toHaveClass("truncate");
  });

  it("submits the page-level image model with storyboard generation", async () => {
    window.localStorage.setItem(
      "mal.production.imageModel.v1:p1",
      "provider::storyboard-image-model",
    );
    renderPage();
    const buttons = await screen.findAllByRole("button", { name: "Generate image" });
    fireEvent.click(buttons[0] as HTMLElement);
    await waitFor(() => expect(generatePosts()).toHaveLength(1));
    expect(generatePosts()[0]?.json.model).toBe("provider::storyboard-image-model");
  });

  it("asks for confirmation after a 409 and resubmits with confirmed:true", async () => {
    harness.generateResponses = [{ error: "continuity_confirmation_required" }];
    renderPage();
    const buttons = await screen.findAllByRole("button", { name: "Generate image" });
    fireEvent.click(buttons[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    expect(dialog).toHaveTextContent("Review these continuity warnings before generating:");
    expect(dialog).toHaveTextContent("Clothing continuity needs manual review before generation.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm and generate" }));
    await waitFor(() => expect(generatePosts()).toHaveLength(2));
    expect(generatePosts()[0]?.json.confirmed).toBe(false);
    expect(generatePosts()[1]?.json.confirmed).toBe(true);
  });

  it("keeps the warning and sends no second request when the confirmation is cancelled", async () => {
    harness.generateResponses = [{ error: "continuity_confirmation_required" }];
    renderPage();
    const buttons = await screen.findAllByRole("button", { name: "Generate image" });
    fireEvent.click(buttons[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    // 遮罩按钮也带 Cancel 的 aria-label，真正的取消按钮排在最后。
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Cancel" }).at(-1) as HTMLElement,
    );
    expect(await screen.findByText(/confirm the continuity warnings/)).toBeInTheDocument();
    expect(generatePosts()).toHaveLength(1);
  });

  it("submits all nine selected images in one request", async () => {
    renderPage();
    await screen.findAllByRole("button", { name: "Generate image" });
    fireEvent.click(screen.getByRole("button", { name: /Select ungenerated images/ }));
    const submit = await screen.findByRole("button", { name: "Generate selected images (9)" });
    fireEvent.click(submit);
    const dialog = await screen.findByRole("dialog");
    expect(generatePosts()).toHaveLength(0);
    fireEvent.click(within(dialog).getByText("Cancel", { selector: "button" }));
    expect(generatePosts()).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(submit);
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Confirm" }),
    );
    await waitFor(() => expect(generatePosts()).toHaveLength(1));
    expect((generatePosts()[0]?.json.storyboardIds as string[]).length).toBe(9);
  });

  it("explains why audio generation is disabled for a shot without dialogue", async () => {
    renderPage();
    const audio = await screen.findAllByRole("button", { name: "Generate audio" });
    expect(audio[0]).toBeDisabled();
    expect(audio[0]).toHaveAttribute("title", expect.stringMatching(/dialogue/i));
  });

  it("shows and enables only the dialogue actually sent to synthesis", async () => {
    harness.storyboards = [
      row(0, { subtitle: "", videoDesc: { dialogue: [{ line: "Tomorrow" }] } }),
      row(1, { subtitle: "On-screen title", videoDesc: { dialogue: [] } }),
    ];
    renderPage();
    expect(await screen.findByText("Tomorrow")).toBeVisible();
    const buttons = screen.getAllByRole("button", { name: "Generate audio" });
    expect(buttons[0]).toBeEnabled();
    expect(buttons[1]).toBeDisabled();
  });

  it("highlights a failed storyboard prompt and offers a per-shot retry", async () => {
    harness.tasks = [
      {
        id: "tp",
        type: "prompt_generation",
        state: "failed",
        relatedObject: { kind: "storyboard", id: "s0" },
        failureReason: "prompt_dialogue_leak",
      },
    ];
    renderPage();
    const retry = await screen.findByRole("button", { name: "Retry this shot" });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(harness.posts.some((p) => p.path.endsWith("/prompts/generate"))).toBe(true),
    );
  });
});

describe("storyboard table readability (F-054 / F-048)", () => {
  beforeEach(() => {
    harness.posts = [];
    harness.generateResponses = [];
    harness.tasks = [];
    harness.storyboards = [row(0, { visualPrompt: "long prompt ".repeat(40) }), row(1)];
  });
  afterEach(cleanup);

  it("clamps a long visual prompt to 3 lines and expands on demand", async () => {
    renderPage();
    const expand = await screen.findByRole("button", { name: "Expand" });
    // 短提示词那一行没有展开按钮，所以全表只有这一个。
    expect(screen.getAllByRole("button", { name: "Expand" })).toHaveLength(1);
    const clamp = expand.previousElementSibling as HTMLElement;
    expect(clamp).toHaveClass("line-clamp-3");
    fireEvent.click(expand);
    expect(clamp).not.toHaveClass("line-clamp-3");
    expect(screen.getByRole("button", { name: "Collapse" })).toBeInTheDocument();
  });

  it("renders the table first and keeps continuity diagnostics collapsed until opened", async () => {
    renderPage();
    await screen.findAllByRole("button", { name: "Generate image" });
    expect(screen.queryByTestId("vcp-storyboard")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Continuity details" });
    const table = screen.getByRole("table");
    // 折叠入口在表格之后。
    expect(table.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByTestId("vcp-storyboard")).toBeInTheDocument();
  });
});
