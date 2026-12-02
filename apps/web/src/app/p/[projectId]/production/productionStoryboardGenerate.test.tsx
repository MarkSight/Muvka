import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { MediaCandidate } from "@/components/MediaCandidateStrip";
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
  search: "",
  projectType: "series",
  episodes: [{ id: "e1", episode: 1, name: "Pilot" }],
  posts: [] as Array<{ path: string; json: Record<string, unknown> }>,
  /** 依次消费的 storyboards/generate 响应；耗尽后返回成功。 */
  generateResponses: [] as Array<{ error: string } | { ok: true }>,
  storyboards: [] as Array<Record<string, unknown>>,
  mediaCandidates: [] as MediaCandidate[],
  tasks: [] as Array<Record<string, unknown>>,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useSearchParams: () => new URLSearchParams(harness.search),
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
    if (init?.method === "PATCH") {
      harness.posts.push({ path, json: init.json ?? {} });
      harness.storyboards = harness.storyboards.map((shot) =>
        path.endsWith(`/${shot.id}`) ? { ...shot, ...init.json } : shot,
      );
      return {};
    }
    if (init?.method === "POST") {
      harness.posts.push({ path, json: init.json ?? {} });
      return { taskIds: [], failures: [] };
    }
    if (path.endsWith("/workflow/todo")) return { kinds: [] };
    if (path.endsWith("/workflow/session")) return { anchor: null, trackModeByEpisode: {} };
    if (path.includes("/episodes")) {
      return { episodes: harness.episodes };
    }
    if (path.includes("/storyboards?")) {
      return {
        storyboards: harness.storyboards,
        storyboardAssets: [],
        mediaCandidates: harness.mediaCandidates,
      };
    }
    if (path.includes("/prompts/preview?")) throw new Error("Preview unavailable");
    if (path.includes("/storyboard-suggestions?")) return { suggestions: [] };
    if (path.includes("/assets?")) return { assets: [], derivedAssets: [] };
    if (path.endsWith("/tasks")) return { tasks: harness.tasks };
    if (path === "/api/projects/p1") return { project: { projectType: harness.projectType } };
    return {};
  }),
}));

vi.mock("@/components/ContinuityPanel", () => ({ ContinuityPanel: () => null }));
vi.mock("@/components/production/VisualContinuityPanel", () => ({
  VisualContinuityPanel: ({ kind }: { kind: string }) => <div data-testid={`vcp-${kind}`} />,
}));
vi.mock("@/components/production/EpisodeRevisionHistory", () => ({
  EpisodeRevisionHistory: () => null,
}));
vi.mock("@/components/production/ReviewAnnotations", () => ({
  ReviewAnnotations: () => <div data-testid="review-annotations" />,
}));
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

function candidate(
  id: string,
  targetId: string,
  extra: Partial<(typeof harness.mediaCandidates)[number]> = {},
): (typeof harness.mediaCandidates)[number] {
  return {
    id,
    targetKind: "storyboard",
    targetId,
    mediaKind: "image",
    state: "succeeded",
    filePath: `${id}.png`,
    ...extra,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <ProductionPage />
      </QueryClientProvider>,
    ),
  };
}

const generatePosts = () => harness.posts.filter((p) => p.path.endsWith("/storyboards/generate"));

describe("storyboard table image generation", () => {
  beforeEach(() => {
    window.localStorage.clear();
    harness.projectType = "series";
    harness.search = "tab=storyboard_table";
    harness.episodes = [{ id: "e1", episode: 1, name: "Pilot" }];
    harness.posts = [];
    harness.mediaCandidates = [];
    harness.generateResponses = [];
    harness.storyboards = Array.from({ length: 9 }, (_, i) => row(i));
    harness.tasks = [];
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("opens the first production step when the episode link has no stage", async () => {
    harness.search = "scriptEpisodeId=e1";
    renderPage();
    const assetStep = await screen.findByRole("button", { name: "Asset list" });
    expect(assetStep).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("button", { name: "Shots" })).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["series", 6],
    ["ad_series", 8],
  ])("keeps the actual %s steps and one current step", async (projectType, count) => {
    harness.projectType = projectType;
    renderPage();
    await waitFor(() => {
      const flow = screen.getByTestId("stage-tabs");
      expect(within(flow).getAllByRole("button")).toHaveLength(count);
      expect(within(flow).getByRole("button", { name: "Shots", current: "step" })).toBeVisible();
      expect(flow.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
      expect(flow.querySelectorAll('.production-flow-number[aria-hidden="true"]')).toHaveLength(
        count,
      );
    });
  });

  it("derives the card accents from actual selection and failure", async () => {
    harness.storyboards = [row(0, { generationState: "failed" })];
    renderPage();
    const shot = await screen.findByRole("article", { name: "Scene 1-1" });
    expect(shot).toHaveAttribute("data-failed", "true");
    expect(shot).not.toHaveAttribute("data-selected");
    const checkbox = within(shot).getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(shot).toHaveAttribute("data-selected", "true");
    fireEvent.click(checkbox);
    expect(shot).not.toHaveAttribute("data-selected");
  });

  it("keeps a fractional shot duration inside its shot card", async () => {
    // 5.166666666666667 是模型按总时长均分时写出的真实浮点值；直接渲染会画到「景别」列上。
    harness.storyboards = [row(0, { durationSec: 5.166666666666667 })];
    renderPage();
    const label = await screen.findByText("5.2s");
    expect(label).toHaveAttribute("title", "5.166666666666667s");
    expect(label.closest("article")).toHaveAccessibleName("Scene 1-1");
  });

  it("binds the header, media, copy, action rack and full-width panels directly to each shot", async () => {
    harness.storyboards = [
      row(0, {
        imagePath: "current.png",
        generationState: "succeeded",
        videoDesc: { dialogue: [{ line: "Tomorrow" }] },
      }),
    ];
    renderPage();
    const shot = await screen.findByRole("article", { name: "Scene 1-1" });
    expect(shot).toHaveClass("production-media-card", "production-shot-card");
    const [header, media, copy, footer] = [...shot.children];
    expect(shot.children).toHaveLength(4);
    expect(header?.matches("header.production-card-header")).toBe(true);
    expect(header!.querySelector(":scope > dl.production-shot-meta")).toHaveTextContent("3s");
    expect(within(header as HTMLElement).getByRole("checkbox", { name: "1-1" })).toBeEnabled();
    expect(media?.matches("div.production-card-media")).toBe(true);
    const monitor = media!.querySelector(":scope > span.production-monitor-frame");
    expect(monitor).toHaveAttribute("aria-hidden", "true");
    expect(monitor).toBeEmptyDOMElement();
    expect(media!.querySelector(".production-card-preview img")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=current.png",
    );
    fireEvent.click(within(media as HTMLElement).getByRole("button", { name: "Preview:" }));
    const preview = await screen.findByRole("dialog", { name: "1-1" });
    expect(within(preview).getByRole("img")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=current.png",
    );
    fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
    expect(copy?.matches("div.production-card-copy")).toBe(true);
    expect(copy).toHaveTextContent("Tomorrow");
    expect(copy).toHaveTextContent("prompt 0");
    expect(footer?.matches("footer.production-card-footer")).toBe(true);
    const [rack, aux] = [...footer!.children];
    expect(rack?.matches(".production-card-actions.production-card-rack")).toBe(true);
    const tools = [...rack!.querySelectorAll(":scope > button")];
    expect(tools.map((tool) => tool.getAttribute("data-shot-tool"))).toEqual([
      "image",
      "edit",
      "prompt",
      "basis",
      "audio",
    ]);
    expect(shot.querySelectorAll('[data-shot-tool="image"]')).toHaveLength(1);
    expect(tools[0]).toHaveAccessibleName("Repaint");
    expect(tools[0]!.querySelector(":scope > span")).toHaveTextContent("Repaint");
    expect(aux).toHaveClass("production-shot-aux");
    expect(within(aux as HTMLElement).getByTestId("review-annotations")).toBeInTheDocument();

    fireEvent.click(within(shot).getByRole("button", { name: "Edit" }));
    expect(shot.querySelector(":scope > form.production-shot-editor")).toBeVisible();
    fireEvent.click(within(shot).getByRole("button", { name: "Preview basis" }));
    const basisError = await within(shot).findByText("Failed to load the basis preview.");
    expect(basisError.parentElement).toBe(shot.querySelector(":scope > .production-shot-basis"));
  });

  it("folds ordinary versions independently and keeps the single adopted image actions", async () => {
    harness.storyboards = [row(0, { imagePath: "one.png" }), row(1, { imagePath: "two.png" })];
    harness.mediaCandidates = [
      candidate("one", "s0", { selected: true }),
      candidate("failed", "s0", { state: "failed", filePath: null }),
      candidate("two", "s1", { selected: true, selectedAt: 30, createdAt: 10 }),
      candidate("older", "s1", { createdAt: 20 }),
    ];
    renderPage();
    const shot = await screen.findByRole("article", { name: "Scene 1-1" });
    const toggle = within(shot).getByRole("button", { name: "Candidates 1", expanded: false });
    expect(toggle).toHaveClass("production-versions-toggle");
    expect(toggle.parentElement).toHaveClass("production-shot-aux");
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(panel).toBe(shot.querySelector(":scope > .production-candidates"));
    expect(panel).not.toBeVisible();
    expect(within(shot).queryByRole("button", { name: "Delete image" })).not.toBeInTheDocument();

    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toBeVisible();
    expect(within(panel!).getByRole("button", { name: "Delete image" })).toBeVisible();
    const otherShot = screen.getByRole("article", { name: "Scene 1-2" });
    const otherToggle = within(otherShot).getByRole("button", {
      name: "Candidates 2",
      expanded: false,
    });
    expect(otherToggle.getAttribute("aria-controls")).not.toBe(panel!.id);

    fireEvent.click(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(panel).not.toBeVisible();
  });

  it("surfaces new candidates even after a personal collapse, and preserves preview and adoption", async () => {
    harness.storyboards = [row(0, { imagePath: "current.png", generationState: "succeeded" })];
    harness.mediaCandidates = [
      candidate("current", "s0", { selected: true, selectedAt: 10 }),
      candidate("pending", "s0", { createdAt: 20 }),
    ];
    const { client } = renderPage();
    const shot = within(await screen.findByRole("article", { name: "Scene 1-1" }));
    const toggle = shot.getByRole("button", { name: "Candidates 2", expanded: true });
    expect(shot.getByRole("button", { name: "Adopt" })).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await act(() =>
      client.invalidateQueries({ queryKey: ["episode-storyboard-table", "p1", "e1"] }),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    harness.mediaCandidates = [
      ...harness.mediaCandidates,
      candidate("newest", "s0", { createdAt: 30 }),
    ];
    await act(() =>
      client.invalidateQueries({ queryKey: ["episode-storyboard-table", "p1", "e1"] }),
    );
    await shot.findByRole("button", { name: "Candidates 3", expanded: true });
    const panel = within(shot.getByRole("region", { name: "Candidates" }));
    fireEvent.click(panel.getAllByRole("button", { name: /^Preview/ })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "1-1" });
    expect(within(dialog).getByRole("img")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=newest.png",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(panel.getAllByRole("button", { name: "Adopt" })[0]!);
    await waitFor(() =>
      expect(harness.posts).toContainEqual({
        path: "/api/projects/p1/media-candidates/newest",
        json: {},
      }),
    );
  });

  it("opens pending versions and keeps adopted and legacy audio one click away", async () => {
    harness.storyboards = [
      row(0),
      row(1),
      row(2, { audioPath: "mix.wav" }),
      row(3, { audioPath: "legacy.wav" }),
      row(4, { generationState: "failed" }),
      row(5),
    ];
    harness.mediaCandidates = [
      candidate("unadopted", "s0"),
      candidate("approve", "s1", { selected: true, gateStatus: "unchecked" }),
      candidate("mix", "s2", {
        mediaKind: "audio",
        audioRole: "mix",
        filePath: "mix.wav",
        selected: true,
      }),
      candidate("line", "s2", { mediaKind: "audio", audioRole: "line", filePath: "line.wav" }),
      candidate("bad", "s4", { state: "failed", filePath: null }),
      candidate("line-only", "s4", { mediaKind: "audio", audioRole: "line" }),
      candidate("queued", "s4", { state: "queued", filePath: null }),
      candidate("new-mix", "s5", { mediaKind: "audio", audioRole: "mix", filePath: "new.wav" }),
    ];
    renderPage();
    await screen.findByRole("article", { name: "Scene 1-1" });
    const card = (order: number) => screen.getByRole("article", { name: `Scene 1-${order}` });
    expect(within(card(1)).getByText("Choose one to adopt")).toBeVisible();
    expect(within(card(2)).getByRole("button", { name: "Approve as keyframe" })).toBeVisible();
    const adoptedMix = within(card(3)).getByRole("button", {
      name: "Candidates 1",
      expanded: false,
    });
    expect(card(3).querySelector("audio")).toBeNull();
    fireEvent.click(adoptedMix);
    expect(card(3).querySelectorAll("audio")).toHaveLength(1);
    expect(card(3).querySelector("audio")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=mix.wav",
    );
    const legacyAudio = within(card(4)).getByRole("button", { name: "Audio", expanded: false });
    expect(card(4).querySelector("audio")).toBeNull();
    fireEvent.click(legacyAudio);
    expect(card(4).querySelector("audio")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=legacy.wav",
    );
    expect(within(card(5)).queryByRole("button", { name: /^Candidates/ })).not.toBeInTheDocument();
    expect(card(5).querySelector(".production-candidates")).not.toBeInTheDocument();
    expect(within(card(5)).getByTestId("media-failure-notice")).toBeVisible();
    expect(
      within(card(6)).getByRole("button", { name: "Candidates 1", expanded: true }),
    ).toBeVisible();
    expect(card(6).querySelector("audio")).toHaveAttribute(
      "src",
      "/api/projects/p1/media?path=new.wav",
    );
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
    fireEvent.click(screen.getByText(/Generate selected.*0/, { selector: "summary" }));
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

  it("opens a shots link and keeps selections when paging in both directions", async () => {
    renderPage();
    const list = await screen.findByRole("list", { name: "Shots" });
    expect(screen.getByRole("button", { name: "Shots" })).toHaveAttribute("aria-current", "step");
    expect(within(list).getAllByRole("article")).toHaveLength(6);
    fireEvent.click(within(list).getByRole("checkbox", { name: "1-1" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Next" })[0]!);
    expect(within(list).getAllByRole("article")).toHaveLength(3);
    fireEvent.click(within(list).getByRole("checkbox", { name: "1-9" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Previous" })[0]!);
    expect(within(list).getByRole("checkbox", { name: "1-1" })).toBeChecked();
    fireEvent.click(screen.getAllByRole("button", { name: "Next" })[0]!);
    expect(within(list).getByRole("checkbox", { name: "1-9" })).toBeChecked();
  });

  it("lands on the focused shot's page without locking pagination", async () => {
    harness.search = "scriptEpisodeId=e1&focus=storyboard:s8";
    renderPage();
    const target = await screen.findByRole("article", { name: "Scene 1-9" });
    expect(target).toBeVisible();
    expect(target).toHaveFocus();
    fireEvent.click(screen.getAllByRole("button", { name: "Previous" })[0]!);
    expect(screen.getByRole("article", { name: "Scene 1-1" })).toBeVisible();
    expect(screen.queryByRole("article", { name: "Scene 1-9" })).toBeNull();
  });

  it("patches only changed shot fields and discards a cancelled draft", async () => {
    renderPage();
    const shot = within(await screen.findByRole("article", { name: "Scene 1-1" }));
    fireEvent.click(shot.getByRole("button", { name: "Edit" }));
    fireEvent.change(shot.getByRole("spinbutton", { name: "Duration" }), {
      target: { value: "4.5" },
    });
    fireEvent.click(shot.getByRole("button", { name: "Cancel" }));
    expect(harness.posts).toHaveLength(0);
    fireEvent.click(shot.getByRole("button", { name: "Edit" }));
    expect(shot.getByRole("spinbutton", { name: "Duration" })).toHaveValue(3);
    fireEvent.change(shot.getByRole("spinbutton", { name: "Duration" }), {
      target: { value: "4.5" },
    });
    fireEvent.click(shot.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(harness.posts).toContainEqual({
        path: "/api/projects/p1/storyboards/s0",
        json: { durationSec: 4.5 },
      }),
    );
    expect(await shot.findByText("4.5s")).toBeVisible();
  });

  it("shows the script entry instead of production steps for an empty project", async () => {
    harness.episodes = [];
    renderPage();
    expect(await screen.findByRole("link", { name: "Script" })).toHaveAttribute(
      "href",
      "/p/p1/script",
    );
    expect(screen.queryByTestId("stage-tabs")).toBeNull();
    expect(screen.queryByRole("list", { name: "Shots" })).toBeNull();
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
    harness.search = "tab=storyboard_table";
    harness.episodes = [{ id: "e1", episode: 1, name: "Pilot" }];
    harness.posts = [];
    harness.mediaCandidates = [];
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

  it("renders the shot list first and keeps continuity diagnostics collapsed until opened", async () => {
    renderPage();
    await screen.findAllByRole("button", { name: "Generate image" });
    expect(screen.queryByTestId("vcp-storyboard")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Continuity details" });
    const table = screen.getByRole("list", { name: "Shots" });
    expect(screen.queryByRole("table")).toBeNull();
    // 折叠入口在表格之后。
    expect(table.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByTestId("vcp-storyboard")).toBeInTheDocument();
  });
});
