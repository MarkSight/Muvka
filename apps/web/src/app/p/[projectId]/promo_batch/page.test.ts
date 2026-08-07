import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { promoBatchPageState, visiblePromoTasks } from "./pageState";

const mocks = vi.hoisted(() => ({
  tasks: [] as Array<Record<string, unknown>>,
  batches: [] as Array<Record<string, unknown>>,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  (globalThis as typeof globalThis & { React?: typeof React }).React = actual as typeof React;
  return actual;
});
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    t: { loading: "Loading", retry: "Retry", tasks: "Tasks" },
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (input: { queryKey: readonly unknown[] }) =>
    input.queryKey[0] === "tasks"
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

const {
  DEFAULT_PROMO_LOOP_RECIPE,
  buildPromoLoopReconciliation,
  buildPromoLoopPhaseProgress,
  detectVariantAxisConflict,
  validatePromoLoopRecipe,
} = PromoBatchPage;

const pageSource = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");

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

  it("shows a deterministic failure as a blocked cell with its reason", () => {
    mocks.tasks = [
      task({
        id: "task-blocked",
        state: "failed",
        failureReason: "model_not_configured",
        payload: { pipeline: "game_promo_clip", clipId: "clip-1", stage: "video" },
      }),
    ];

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

    const html = renderPage();
    expect(cellHtml(html, "clip-1", "video")).toContain(">重试</button>");
    expect(cellHtml(html, "clip-2", "video")).not.toContain(">重试</button>");
  });

  it("keeps non-batch and agent tasks in the project task flow", () => {
    const tasks = [
      { id: "batch-task", type: "video_composite", state: "running" },
      { id: "ordinary-task", type: "prompt_generation", state: "failed" },
      { id: "agent-task", type: "agent_tool", state: "succeeded" },
    ];

    expect(visiblePromoTasks(tasks)).toEqual(tasks);
    expect(pageSource).toContain("显示该项目全部任务，包括非批量与 agent 发起的任务。");
  });

  it("renders the three loop areas and all four page-state markers", () => {
    expect(pageSource).toContain('data-testid="promo-loop-recipe"');
    expect(pageSource).toContain('data-testid="promo-loop-phases"');
    expect(pageSource).toContain('data-testid="promo-loop-reconciliation"');
    expect(pageSource).toContain('data-testid="promo-project-tasks"');
    expect(pageSource).toContain("loading");
    expect(pageSource).toContain("permission_denied");
    expect(pageSource).toContain("批量循环");
    expect(pageSource).toContain("下一步");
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

  it("keeps phase two behind the phase-one barrier and counts each stage", () => {
    const phaseTasks = [
      task({
        id: "feature-1",
        payload: {
          pipeline: "game_promo_clip",
          clipId: "clip-1",
          phase: "phase1",
          stage: "feature_card",
        },
      }),
      task({
        id: "prompt-1",
        state: "running",
        payload: {
          pipeline: "game_promo_clip",
          clipId: "clip-1",
          phase: "phase1",
          stage: "prompt",
        },
      }),
      task({
        id: "video-1",
        state: "running",
        payload: {
          pipeline: "game_promo_clip",
          clipId: "clip-1",
          phase: "phase2",
          stage: "ai_video",
        },
      }),
    ];
    const progress = buildPromoLoopPhaseProgress(phaseTasks);
    expect(progress.phase1.completed).toBe(1);
    expect(progress.phase1.total).toBe(5);
    expect(progress.phase2.state).toBe("waiting");
    expect(progress.barrier).toBe("locked");
    expect(progress.phase1.stages).toEqual([
      "read_image",
      "feature_card",
      "recipe",
      "script",
      "prompt",
    ]);
    expect(progress.phase2.stages).toEqual([
      "first_frame",
      "ai_video",
      "composite",
      "overlay",
      "delivery_gate",
    ]);
  });

  it("builds the reconciliation rows used by the third area", () => {
    const report = buildPromoLoopReconciliation(
      [
        task({
          id: "composite-1",
          payload: {
            pipeline: "game_promo_clip",
            batchId: "batch-1",
            clipId: "clip-1",
            stage: "composite",
            tags: { hookType: "movement", gameplayProofProvenance: "synthesized" },
            featureCardConfidence: "low",
          },
        }),
        task({
          id: "gate-1",
          payload: {
            pipeline: "game_promo_clip",
            batchId: "batch-1",
            clipId: "clip-1",
            stage: "delivery_gate",
            gate: "pass",
          },
        }),
        task({
          id: "video-2",
          state: "failed",
          failureReason: "model_not_configured",
          payload: {
            pipeline: "game_promo_clip",
            batchId: "batch-1",
            clipId: "clip-2",
            stage: "ai_video",
          },
        }),
        task({
          id: "video-3",
          state: "running",
          payload: {
            pipeline: "game_promo_clip",
            batchId: "batch-1",
            clipId: "clip-3",
            stage: "ai_video",
          },
        }),
      ],
      { ...DEFAULT_PROMO_LOOP_RECIPE, count: 3 },
      "batch-1",
    );

    expect(report).toMatchObject({
      planned: 3,
      succeeded: 1,
      blocked: { total: 1, byReason: { model_not_configured: 1 } },
      running: 1,
      passedGate: 1,
      lowConfidenceFeatureCards: 1,
      syntheticGameplayProofRatio: 1,
      variantAxis: "hook",
    });
    expect(report.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clipId: "clip-1",
          state: "succeeded",
          deliveryGate: "pass",
        }),
        expect.objectContaining({ clipId: "clip-2", state: "blocked" }),
        expect.objectContaining({ clipId: "clip-3", state: "running" }),
      ]),
    );
  });
});
