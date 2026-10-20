import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 制作页资产页签衍生资产行「生成图片」入口的验收。
 *
 * 渲染真实的制作页与真实的 `AssetDerivedRows`（只 mock 网络层、i18n、路由与几个无关的重型子组件），
 * 这样才验得到「行内按钮 → 提交体 → 409 确认 → 重提 → 确认记忆」这条真实链路。
 * 守护的契约（回归来源 docs/fixlog/2026-10-09-衍生资产图片生成入口.md）：衍生资产行原先只有
 * 「重新生成提示词」，没有出图入口；由「分析衍生资产」创建的衍生资产只带提示词、永远停在
 * 「待处理 / 尚未生成」，从资产清单无法继续。现在每行必须有出图按钮：无图时按现有提示词出图
 * （`promptMode: "reuse"`），已有图时按「重新生成」语义先确认覆盖再走 `promptMode: "regenerate"`，
 * 且与基础资产一样接连贯性确认编排（409 → 确认框 → `confirmed: true` 重提 → 按分集写确认记忆）。
 */
const harness = vi.hoisted(() => ({
  /** 依次消费的 assets/generate 响应；耗尽后按成功处理。 */
  generateResponses: [] as Array<{ status: 409; failures: unknown[] } | { ok: true }>,
  posts: [] as Array<{ path: string; json: Record<string, unknown> }>,
  /** 本集资产清单里返回的衍生资产行。 */
  derivedAssets: [] as Array<Record<string, unknown>>,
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
      return { assets: [asset()], derivedAssets: harness.derivedAssets, mediaCandidates: [] };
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

/** 一张已生成的基础资产：衍生行只挂在有资产的卡片下。 */
function asset() {
  return {
    id: "a1",
    type: "character",
    name: "Hero",
    description: "",
    prompt: "a hero",
    generationState: "succeeded",
    errorReason: null,
    generatedImagePath: "/media/hero.png",
    referenceImagePath: null,
    filePath: null,
  };
}

/** 一条衍生资产行；`generatedImagePath` 决定按钮是「生成图片」还是「重新生成」。 */
function derived(overrides: Record<string, unknown> = {}) {
  return {
    id: "d1",
    baseAssetId: "a1",
    kind: "role",
    name: "Winter outfit",
    prompt: "character design sheet",
    usageScenario: "",
    generationState: "idle",
    generatedImagePath: null,
    ...overrides,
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

const generatePosts = () => harness.posts.filter((p) => p.path.endsWith("/assets/generate"));

describe("production derived asset image generation", () => {
  beforeEach(() => {
    harness.generateResponses = [];
    harness.posts = [];
    harness.derivedAssets = [derived()];
  });
  afterEach(cleanup);

  it("generates an image for an ungenerated derived row with its existing prompt", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Generate image" }));

    await waitFor(() => expect(generatePosts()).toHaveLength(1));
    // 已有提示词就走 `reuse`：出图按钮不该顺手重写用户看得见的提示词（那是提示词按钮的职责）。
    expect(generatePosts()[0]?.json).toMatchObject({
      assetIds: [],
      derivedAssetIds: ["d1"],
      promptMode: "reuse",
      model: null,
      confirmed: false,
    });
  });

  it("asks for confirmation after a 409 and resubmits the derived row with confirmed:true", async () => {
    harness.generateResponses = [
      {
        status: 409,
        failures: [
          {
            code: "continuity_confirmation_required",
            derivedAssetId: "d1",
            targetId: "d1",
            // 衍生资产是项目级的，准入结果里 `episodeId` 为 null：没有分集记忆可写，但确认框与重提照旧。
            details: { episodeId: null },
          },
        ],
      },
    ];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Generate image" }));

    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    expect(dialog).toHaveTextContent("Review these continuity warnings before generating:");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm and generate" }));

    await waitFor(() => expect(generatePosts()).toHaveLength(2));
    expect(generatePosts()[1]?.json).toMatchObject({ derivedAssetIds: ["d1"], confirmed: true });
    // 没有分集 id 就不写确认记忆（ack 端点按集，资产生成拿不到分集）。
    expect(harness.posts.some((p) => p.path.endsWith("/continuity/ack"))).toBe(false);
  });

  it("confirms the overwrite and rewrites the prompt when the derived row already has an image", async () => {
    harness.derivedAssets = [derived({ generatedImagePath: "/media/winter.png" })];
    renderPage();

    // 已有图时按钮是「重新生成」，语义与画布节点一致：先确认覆盖，再走 regenerate。
    fireEvent.click(await screen.findByRole("button", { name: "Regenerate" }));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 3000 });
    expect(dialog).toHaveTextContent("This overwrites the existing result");
    fireEvent.click(within(dialog).getByRole("button", { name: "Regenerate" }));

    await waitFor(() => expect(generatePosts()).toHaveLength(1));
    expect(generatePosts()[0]?.json).toMatchObject({
      derivedAssetIds: ["d1"],
      promptMode: "regenerate",
      confirmed: false,
    });
  });
});
