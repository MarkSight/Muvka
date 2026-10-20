import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 制作页资产页签「生成所选」提交路径的验收。
 *
 * 渲染真实的制作页资产页签，只 mock 网络层、i18n、路由与几个与本路径无关的重型子组件——这样才复现得出
 * 「409 `continuity_confirmation_required` 后确认框不出现」这类需要真实 hook 时序的问题。
 * 守护的契约（回归来源 docs/fixlog/2026-10-09-资产生成入口连贯性确认接线.md）：资产类生成原先没有
 * 确认流程，409 只会被显示成一句错误文案，生成永远发不出去；现在必须弹确认框，确认后带
 * `confirmed: true` 重提一次，并按失败项里的 `details.episodeId` 落一次确认记忆。
 */
const harness = vi.hoisted(() => ({
  /** 依次消费的 assets/generate 响应；耗尽后按成功处理。 */
  generateResponses: [] as Array<{ status: 409; failures: unknown[] } | { ok: true }>,
  posts: [] as Array<{ path: string; json: Record<string, unknown> }>,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useSearchParams: () => new URLSearchParams("tab=asset_list"),
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en, setLocale: vi.fn() }) };
});

vi.mock("@/lib/api", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method === "POST") {
      harness.posts.push({ path, json: init.json ?? {} });
      return { taskIds: [], failures: [] };
    }
    if (path.endsWith("/workflow/todo")) return { kinds: [] };
    if (path.endsWith("/workflow/session")) return { anchor: null, trackModeByEpisode: {} };
    if (path.includes("/episodes")) return { episodes: [{ id: "e1", episode: 1, name: "Pilot" }] };
    if (path.includes("/assets?")) {
      return { assets: [asset()], derivedAssets: [], mediaCandidates: [] };
    }
    if (path.includes("/storyboards?")) {
      return { storyboards: [], storyboardAssets: [], mediaCandidates: [] };
    }
    if (path.endsWith("/tasks")) return { tasks: [] };
    if (path === "/api/projects/p1") return { project: { projectType: "series" } };
    return {};
  }),
  requestJson: vi.fn(
    async (path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
      harness.posts.push({ path, json: init?.json ?? {} });
      const next = harness.generateResponses.shift() ?? { ok: true };
      if ("status" in next) {
        return {
          ok: false,
          failure: {
            status: next.status,
            body: {
              error: "continuity_confirmation_required",
              code: "continuity_confirmation_required",
              failures: next.failures,
            },
          },
        };
      }
      return { ok: true, data: { taskIds: ["t1"], createdTaskIds: ["t1"], failures: [] } };
    },
  ),
}));

vi.mock("@/components/MediaPreview", () => ({
  MediaPreview: () => null,
  resolveMediaSrc: (_projectId: string, src: string) => src,
  useProjectRatio: () => "16:9",
}));
vi.mock("@/components/AdaptiveMediaRail", () => ({ AdaptiveMediaRail: () => null }));
vi.mock("@/components/AssetCardProcessing", () => ({ AssetCardProcessing: () => null }));
vi.mock("@/components/AssetDerivedRows", () => ({ AssetDerivedRows: () => null }));
vi.mock("@/components/ContinuityPanel", () => ({ ContinuityPanel: () => null }));
vi.mock("@/components/production/VisualContinuityPanel", () => ({
  VisualContinuityPanel: () => null,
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

/** 一张未生成的资产：`isUngeneratedAsset` 只看结果媒体路径，两个都为 null 才算未生成。 */
function asset() {
  return {
    id: "a1",
    type: "character",
    name: "Hero",
    description: "",
    prompt: "a hero",
    generationState: "idle",
    errorReason: null,
    generatedImagePath: null,
    referenceImagePath: null,
    filePath: null,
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

/** 勾选「全选未生成」并点批量生成，返回这次点击前已经发生的 POST 数。 */
async function submitBatchGeneration() {
  fireEvent.click(await screen.findByRole("button", { name: /Select all ungenerated/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Generate selected/ }));
}

const generatePosts = () => harness.posts.filter((p) => p.path.endsWith("/assets/generate"));

describe("production asset panel image generation", () => {
  beforeEach(() => {
    harness.generateResponses = [];
    harness.posts = [];
  });
  afterEach(cleanup);

  it("asks for confirmation after a 409 and resubmits with confirmed:true", async () => {
    harness.generateResponses = [
      {
        status: 409,
        failures: [
          {
            code: "continuity_confirmation_required",
            targetId: "a1",
            // 基础资产是项目级的，准入结果里 `episodeId` 为 null：没有分集记忆可写，但确认框与重提照旧。
            name: "Alice",
            details: {
              episodeId: null,
              confirmationWarnings: [
                { code: "continuity_clothing_unverifiable" },
                { code: "continuity_weather_unverifiable" },
              ],
            },
          },
        ],
      },
    ];
    renderPage();
    await submitBatchGeneration();

    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    expect(dialog).toHaveTextContent("Review these continuity warnings before generating:");
    expect(dialog).toHaveTextContent("Alice");
    expect(dialog).toHaveTextContent("Clothing continuity needs manual review before generation.");
    expect(dialog).toHaveTextContent("Weather continuity needs manual review before generation.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm and generate" }));

    await waitFor(() => expect(generatePosts()).toHaveLength(2));
    expect(generatePosts()[0]?.json.confirmed).toBe(false);
    expect(generatePosts()[1]?.json.confirmed).toBe(true);
    // 没有分集 id 就不写确认记忆（ack 端点按集，资产生成拿不到分集）。
    expect(harness.posts.some((p) => p.path.endsWith("/continuity/ack"))).toBe(false);
  });

  it("keeps the warning and sends no second request when the confirmation is cancelled", async () => {
    harness.generateResponses = [
      {
        status: 409,
        failures: [
          {
            code: "continuity_confirmation_required",
            targetId: "a1",
            details: { episodeId: null },
          },
        ],
      },
    ];
    renderPage();
    await submitBatchGeneration();

    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    // 遮罩按钮也带 Cancel 的 aria-label，真正的取消按钮排在最后。
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Cancel" }).at(-1) as HTMLElement,
    );
    expect(await screen.findByText(/confirm the continuity warnings/)).toBeInTheDocument();
    expect(generatePosts()).toHaveLength(1);
    expect(harness.posts.some((p) => p.path.endsWith("/continuity/ack"))).toBe(false);
  });
});
