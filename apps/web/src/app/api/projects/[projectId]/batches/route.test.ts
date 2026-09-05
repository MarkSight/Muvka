import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createPromoBatchRun: vi.fn(),
  enqueueClipPlanGeneration: vi.fn(),
  defaultModelRefForKind: vi.fn((_: unknown, __: string, kind: string): string | null =>
    kind === "text" ? "lmstudio::text" : "comfyui::video",
  ),
}));

vi.mock("@/lib/server/guard", () => ({
  requireProject: vi.fn(async () => ({ id: "p" })),
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: {}, taskCenter: {} })),
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: mocks.defaultModelRefForKind,
}));
vi.mock("@/lib/server/dataObjects/promoBatchCommands", () => ({
  createPromoBatchRun: mocks.createPromoBatchRun,
}));
vi.mock("@/lib/server/creativeDocumentTasks", () => ({
  enqueueClipPlanGeneration: mocks.enqueueClipPlanGeneration,
}));
vi.mock("@/lib/server/promoBatchValidation", () => ({
  validateLoopRecipeVariants: vi.fn((input: unknown) => {
    const raw = input as Record<string, unknown>;
    if (raw.variantAxis === "aspect" || raw.variantAxis === "locale") {
      return { ok: false, code: "delivery_dimension_not_experimental", dimension: raw.variantAxis };
    }
    if (
      raw.variantAxis === "hook" &&
      Array.isArray(raw.durationTiers) &&
      raw.durationTiers.length > 1
    ) {
      return {
        ok: false,
        code: "variant_axis_conflict",
        conflictDimensions: ["style", "duration"],
      };
    }
    return {
      ok: true,
      recipe: { aspects: ["16:9", "9:16"], locales: ["zh", "en"] },
      deliveryCount: 200,
    };
  }),
}));

import { POST } from "./route";

const baseRecipe = {
  name: "Loop",
  count: 50,
  casting: {
    total: 3,
    leadCount: 1,
    supportCount: 2,
    pool: ["a", "b", "c"],
  },
};

function request(body: unknown) {
  return new Request("http://localhost/api/projects/p/batches", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("batch creation validation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createPromoBatchRun.mockReturnValue({
      ok: true,
      value: { id: "batch_1", projectId: "p", state: "pending" },
      reused: false,
    });
    mocks.enqueueClipPlanGeneration.mockReturnValue({ task: { id: "task_clip_plan_1" } });
  });

  it("accepts a single experimental axis", async () => {
    const response = await POST(
      request({
        ...baseRecipe,
        variantAxis: "style",
        narrativeStyleIds: ["a", "b"],
        durationTiers: [30],
      }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      valid: true,
      deliveryCount: 200,
      deliveryDimensions: { aspects: ["16:9", "9:16"], locales: ["zh", "en"] },
    });
  });

  it("returns 400 with both conflicting dimensions", async () => {
    const response = await POST(
      request({
        ...baseRecipe,
        variantAxis: "hook",
        narrativeStyleIds: ["a", "b"],
        durationTiers: [15, 30],
      }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "variant_axis_conflict",
      conflictDimensions: ["style", "duration"],
    });
  });

  it("keeps aspect and locale out of the experiment axis", async () => {
    const response = await POST(
      request({ ...baseRecipe, variantAxis: "aspect", durationTiers: [30] }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "delivery_dimension_not_experimental",
      dimension: "aspect",
    });
  });

  it("creates a batch from selected existing episodes", async () => {
    const response = await POST(
      request({
        name: "Existing clips",
        mode: "existing",
        episodeIds: ["episode_1", "episode_2"],
        params: {
          aspects: ["16:9", "9:16"],
          modelTier: "balanced",
          candidatesPerTrack: 2,
          maxRetries: 2,
          concurrency: 1,
        },
      }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ batchId: "batch_1" });
    expect(mocks.createPromoBatchRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectId: "p", actor: "user", source: "api" }),
      expect.objectContaining({
        name: "Existing clips",
        params: expect.objectContaining({
          mode: "existing",
          episodeIds: ["episode_1", "episode_2"],
        }),
      }),
    );
    expect(mocks.enqueueClipPlanGeneration).not.toHaveBeenCalled();
  });

  it("creates a batch and starts recipe generation for generate mode", async () => {
    const response = await POST(
      request({
        mode: "generate",
        generateCount: 3,
        params: {
          aspects: ["16:9"],
          modelTier: "balanced",
          candidatesPerTrack: 1,
          maxRetries: 2,
          concurrency: 1,
        },
      }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ batchId: "batch_1" });
    expect(mocks.enqueueClipPlanGeneration).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "p",
      { count: 3, batchId: "batch_1" },
    );
  });

  it("preflights both text and video models before writing a batch", async () => {
    mocks.defaultModelRefForKind.mockReturnValue(null);

    const response = await POST(
      request({
        mode: "existing",
        episodeIds: ["episode_1"],
        params: {
          aspects: ["16:9"],
          modelTier: "balanced",
          candidatesPerTrack: 1,
          maxRetries: 2,
          concurrency: 1,
        },
      }),
      { params: Promise.resolve({ projectId: "p" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "model_not_configured",
      missing: ["text", "video"],
    });
    expect(mocks.createPromoBatchRun).not.toHaveBeenCalled();
    expect(mocks.enqueueClipPlanGeneration).not.toHaveBeenCalled();
  });
});
