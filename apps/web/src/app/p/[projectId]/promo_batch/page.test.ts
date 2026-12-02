import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { stripComments } from "@/lib/stripComments";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { promoBatchPageState, visiblePromoTasks } from "./pageState";

const mocks = vi.hoisted(() => ({
  tasks: [] as Array<Record<string, unknown>>,
  batches: [] as Array<Record<string, unknown>>,
  detail: null as {
    view?: Record<string, unknown>;
    reconciliation?: Record<string, unknown>;
  } | null,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  (globalThis as typeof globalThis & { React?: typeof React }).React = actual as typeof React;
  return actual;
});
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({ t: DICTIONARIES.en }),
  };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: (input: { queryKey: readonly unknown[] }) =>
    input.queryKey[0] === "promo-batch-detail"
      ? { data: mocks.detail, isLoading: false, error: null, refetch: vi.fn() }
      : input.queryKey[0] === "tasks"
        ? { data: { tasks: mocks.tasks }, isLoading: false, error: null, refetch: vi.fn() }
        : { data: { batches: mocks.batches }, isLoading: false, error: null, refetch: vi.fn() },
  useMutation: () => ({ isPending: false, variables: undefined, mutate: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "project-1" }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}));

import PromoBatchPage from "./page";

const { DEFAULT_PROMO_LOOP_RECIPE, detectVariantAxisConflict, validatePromoLoopRecipe } =
  PromoBatchPage;

const pageSource = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");

// 断言查的是源码里的硬编码中文文案，不是注释。注释按 D-002 用中文写，
// 所以先剥注释再匹配；字符串字面量原样保留，硬编码文案仍然会被抓到。
const pageSourceWithoutComments = stripComments(pageSource);

function task(overrides: Record<string, unknown>) {
  return {
    id: "task-default",
    type: "video_generation",
    description: "task",
    model: null,
    state: "succeeded",
    startTime: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 2,
    payload: {},
    createdAt: 1,
    relatedObject: null,
    ...overrides,
  };
}

const SERVER_BATCH_STAGES = [
  "script",
  "shooting_plan",
  "storyboard",
  "keyframe",
  "track_prompt",
  "video",
] as const;

function serverClip(
  clipId: string,
  overrides: Record<string, Record<string, unknown>> = {},
): Record<string, unknown> {
  const stages = Object.fromEntries(
    SERVER_BATCH_STAGES.map((stage) => [
      stage,
      {
        state: "pending",
        taskId: null,
        failureReason: null,
        retryCount: 0,
        maxRetries: 0,
        createdAt: null,
        ...overrides[stage],
      },
    ]),
  );
  return { clipId, scriptEpisodeId: null, stages };
}

function serverBatchDetail(clips: Array<Record<string, unknown>>) {
  mocks.batches = [{ id: "batch-1", name: "服务端批次", state: "running" }];
  mocks.detail = {
    view: { batch: { id: "batch-1" }, clips },
    reconciliation: {
      batchId: "batch-1",
      planned: clips.length,
      succeeded: 0,
      blocked: { total: 0, byReason: {} },
      running: 0,
      passedGate: 0,
      lowConfidenceFeatureCards: 0,
      syntheticGameplayProofRatio: 0,
      variantAxis: null,
      seed: null,
      items: [],
    },
  };
}

function renderPage() {
  return renderToStaticMarkup(React.createElement(PromoBatchPage));
}

function cellHtml(html: string, clipId: string, stage: string) {
  const start = html.indexOf(`data-testid="promo-batch-cell-${clipId}-${stage}"`);
  const end = html.indexOf("</td>", start);
  return start >= 0 && end >= 0 ? html.slice(start, end) : "";
}

describe("promo_batch page skeleton", () => {
  beforeEach(() => {
    mocks.tasks = [];
    mocks.batches = [];
    mocks.detail = null;
  });

  it("exposes loading, empty, error, and permission-denied states", () => {
    expect(promoBatchPageState({ isLoading: true, tasks: [] })).toBe("loading");
    expect(promoBatchPageState({ isLoading: false, tasks: [] })).toBe("empty");
    expect(
      promoBatchPageState({ isLoading: false, tasks: [], error: new Error("network_error") }),
    ).toBe("error");
    expect(
      promoBatchPageState({ isLoading: false, tasks: [], error: new Error("forbidden") }),
    ).toBe("permission_denied");
  });

  it("keeps every project task visible, including non-batch and agent tasks", () => {
    const tasks = [
      { id: "batch-task", type: "video_composite", state: "running" },
      { id: "ordinary-task", type: "prompt_generation", state: "failed" },
      { id: "agent-task", type: "agent_tool", state: "succeeded" },
    ];

    expect(visiblePromoTasks(tasks)).toEqual(tasks);
  });

  it("uses the existing project task data source and keeps a new-batch entry", () => {
    expect(pageSource).toContain("`/api/projects/${projectId}/tasks`");
    expect(pageSource).toContain('data-testid="promo-batch-list"');
    expect(pageSource).toContain('data-testid="promo-batch-create"');
    expect(pageSource).toContain('data-testid="promo-project-tasks"');
    expect(pageSource).toContain("failed");
  });

  it("keeps the recipe and task flow available when there is no batch", () => {
    mocks.tasks = [task({ id: "ordinary-task" })];
    const doc = new DOMParser().parseFromString(renderPage(), "text/html");
    expect(
      doc.querySelector('.promo-batch-config [data-testid="promo-batch-empty"]'),
    ).not.toBeNull();
    const form = doc.querySelector(".promo-recipe-form");
    const advanced = form?.querySelector("details");
    expect(advanced?.hasAttribute("open")).toBe(false);
    expect(advanced?.querySelector('[data-testid="promo-loop-variant-axis"]')).not.toBeNull();
    expect(form?.querySelector('[data-testid="promo-loop-count"]')?.closest("details")).toBeNull();
    expect(form?.querySelector('[data-testid="promo-loop-submit"]')?.closest("details")).toBeNull();
    expect(
      doc.querySelector('.promo-batch-activity [data-testid="promo-batch-list"]'),
    ).not.toBeNull();
    expect(doc.querySelector(".promo-batch-detail")).toBeNull();
    expect(doc.querySelector('[data-testid="promo-project-tasks"] table')).not.toBeNull();
  });

  it("separates batch progress from its scrollable stage matrix, even before project tasks exist", () => {
    serverBatchDetail([serverClip("clip-1")]);
    const doc = new DOMParser().parseFromString(renderPage(), "text/html");
    expect(doc.querySelector('[data-testid="promo-batch-empty"]')).toBeNull();
    expect(
      doc.querySelector('.promo-batch-activity [data-testid="promo-loop-phases"]'),
    ).not.toBeNull();
    const region = doc.querySelector('.promo-batch-detail [data-testid="promo-batch-matrix"]');
    expect(region?.classList.contains("promo-batch-table-scroll")).toBe(true);
    expect(region?.getAttribute("aria-labelledby")).toBe("promo-batch-matrix-heading");
    expect(region?.getAttribute("tabindex")).toBe("0");
    expect(region?.querySelector("table")).not.toBeNull();
  });

  it("shows a deterministic failure as a blocked cell with its reason", () => {
    mocks.tasks = [
      task({
        id: "task-blocked",
        state: "failed",
        failureReason: "model_not_configured",
        payload: { pipeline: "game_promo_clip", clipId: "clip-1", stage: "video" },
      }),
    ];
    serverBatchDetail([
      serverClip("clip-1", {
        video: {
          state: "blocked",
          taskId: "task-blocked",
          failureReason: "model_not_configured",
          maxRetries: 2,
        },
      }),
    ]);

    const html = renderPage();
    expect(html).toContain('data-testid="promo-batch-cell-clip-1-video"');
    expect(html).toContain('title="model_not_configured"');
    expect(html).toContain("model_not_configured");
    expect(html).not.toContain('data-testid="promo-batch-cell-clip-1-video"><span');
  });

  it("only exposes retry for a retryable transient cell", () => {
    mocks.tasks = [
      task({
        id: "task-retryable",
        state: "failed",
        failureReason: "upstream_timeout",
        retryCount: 1,
        payload: { pipeline: "game_promo_clip", clipId: "clip-1", stage: "video" },
      }),
      task({
        id: "task-exhausted",
        state: "failed",
        failureReason: "upstream_503",
        retryCount: 2,
        createdAt: 2,
        payload: { pipeline: "game_promo_clip", clipId: "clip-2", stage: "video" },
      }),
    ];
    serverBatchDetail([
      serverClip("clip-1", {
        video: {
          state: "failed",
          taskId: "task-retryable",
          failureReason: "upstream_timeout",
          retryCount: 1,
          maxRetries: 2,
        },
      }),
      serverClip("clip-2", {
        video: {
          state: "failed",
          taskId: "task-exhausted",
          failureReason: "upstream_503",
          retryCount: 2,
          maxRetries: 2,
        },
      }),
    ]);

    const html = renderPage();
    expect(cellHtml(html, "clip-1", "video")).toContain(">Retry</button>");
    expect(cellHtml(html, "clip-2", "video")).not.toContain(">Retry</button>");
  });

  it("keeps non-batch and agent tasks in the project task flow", () => {
    const tasks = [
      { id: "batch-task", type: "video_composite", state: "running" },
      { id: "ordinary-task", type: "prompt_generation", state: "failed" },
      { id: "agent-task", type: "agent_tool", state: "succeeded" },
    ];

    expect(visiblePromoTasks(tasks)).toEqual(tasks);
    expect(DICTIONARIES.zh.promoProjectTasksHint).toContain("显示该项目全部任务");
  });

  it("renders the three loop areas and all four page-state markers", () => {
    expect(pageSource).toContain('data-testid="promo-loop-recipe"');
    expect(pageSource).toContain('data-testid="promo-loop-phases"');
    expect(pageSource).toContain('data-testid="promo-loop-reconciliation"');
    expect(pageSource).toContain('data-testid="promo-project-tasks"');
    expect(pageSource).toContain("loading");
    expect(pageSource).toContain("permission_denied");
    expect(pageSource).toContain("t.promoBatchPageTitle");
    expect(pageSourceWithoutComments).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("uses the frozen loop defaults without embedding prompt templates", () => {
    expect(DEFAULT_PROMO_LOOP_RECIPE.purpose).toBe("ua_creative");
    expect(DEFAULT_PROMO_LOOP_RECIPE.aspects).toEqual(["16:9", "9:16"]);
    expect(DEFAULT_PROMO_LOOP_RECIPE.locales).toEqual(["zh", "en"]);
    expect(DEFAULT_PROMO_LOOP_RECIPE.audio).toMatchObject({ source: "ltx_sync", music: false });
    expect(pageSource).not.toContain("prompts/generate");
    expect(pageSource).not.toMatch(/[,{]\s*prompt\s*[:=]\s*["'`]/);
  });

  it("reports a variant-axis conflict immediately and keeps one axis otherwise", () => {
    const conflict = detectVariantAxisConflict({
      ...DEFAULT_PROMO_LOOP_RECIPE,
      hookTypeIds: ["movement", "reveal"],
      durationTiers: ["15", "30"],
    });
    expect(conflict).toEqual(["hook", "duration"]);
    expect(validatePromoLoopRecipe({ ...DEFAULT_PROMO_LOOP_RECIPE })).toMatchObject({ ok: true });
    expect(
      validatePromoLoopRecipe({
        ...DEFAULT_PROMO_LOOP_RECIPE,
        hookTypeIds: ["movement", "reveal"],
        durationTiers: ["15", "30"],
      }),
    ).toMatchObject({
      ok: false,
      code: "variant_axis_conflict",
      conflictDimensions: ["hook", "duration"],
    });
  });

  it("renders the server reconciliation when it disagrees with client task rows", () => {
    mocks.batches = [{ id: "batch-server", name: "服务端批次", state: "running" }];
    mocks.tasks = [
      task({
        id: "client-only-task",
        state: "failed",
        failureReason: "client_derived_value",
        payload: {
          pipeline: "game_promo_clip",
          batchId: "batch-server",
          clipId: "client-only-clip",
          stage: "ai_video",
        },
      }),
    ];
    mocks.detail = {
      view: { batch: { id: "batch-server" }, clips: [] },
      reconciliation: {
        batchId: "batch-server",
        planned: 7,
        succeeded: 6,
        blocked: { total: 0, byReason: {} },
        running: 1,
        passedGate: 6,
        lowConfidenceFeatureCards: 2,
        syntheticGameplayProofRatio: 0.25,
        variantAxis: "style",
        seed: "server-seed",
        items: [
          {
            clipId: "server-derived-clip",
            state: "succeeded",
            blockedReason: null,
            deliveryGate: "pass",
            featureCardConfidence: "high",
            tagVector: { source: "server" },
          },
        ],
      },
    };

    const html = renderPage();

    expect(html).toMatch(
      /data-testid="promo-reconciliation-planned"><p[^>]*>Planned<\/p><p[^>]*>7<\/p>/,
    );
    expect(html).toContain('data-testid="promo-reconciliation-item-server-derived-clip"');
    expect(html).not.toContain('data-testid="promo-reconciliation-item-client-only-clip"');
  });
});
