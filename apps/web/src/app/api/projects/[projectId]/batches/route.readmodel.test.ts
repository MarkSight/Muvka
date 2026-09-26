import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 批次读模型与选角冻结的接线守卫：守住宣发链路交付评审时发现的两处断线。
 *
 * 1. `GET /batches` 当时根本不存在，批次控制台吞掉 405 后永远渲染空骨架——`promoBatchView` 写好了
 *    却没人调（来源 docs/designs/2026-08-06-游戏宣发视频制作流程设计.md 的 D-062/D-137）。
 * 2. `generateCastingSequence` 没有生产调用方，「每条片段 3 人、1 个主角」的规则走不到真实路径，
 *    批次也无法按 seed 重放（同文档的 D-133）。
 * 层内只打桩守卫、数据 owner、校验器与 `serverContext`（`select` 链返回 `mocks.rows`）；选角序列用
 * 真实实现，所以「同一 seed 同一阵容」与「池子不足报错」验的是真代码。
 * fixture 的 `seed: "seed-42"` 是固定种子，重放用例因此不依赖随机性。校验器被固定为通过，
 * 第三个用例的 400 只可能来自真实的 `generateCastingSequence`。
 */

const mocks = vi.hoisted(() => ({
  createPromoBatchRun: vi.fn(),
  enqueueClipPlanGeneration: vi.fn(),
  readPromoBatchView: vi.fn(),
  loopReconciliation: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => ({ id: "p" })) }));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: vi.fn((_: unknown, __: string, kind: string) =>
    kind === "text" ? "lmstudio::text" : "comfyui::video",
  ),
}));
vi.mock("@/lib/server/dataObjects/promoBatchCommands", () => ({
  createPromoBatchRun: mocks.createPromoBatchRun,
}));
vi.mock("@/lib/server/creativeDocumentTasks", () => ({
  enqueueClipPlanGeneration: mocks.enqueueClipPlanGeneration,
}));
vi.mock("@/lib/server/promoBatchView", () => ({
  readPromoBatchView: mocks.readPromoBatchView,
  loopReconciliation: mocks.loopReconciliation,
}));
vi.mock("@/lib/server/promoBatchValidation", () => ({
  validateLoopRecipeVariants: vi.fn((input: unknown) => ({
    ok: true,
    recipe: input as Record<string, unknown>,
    deliveryCount: 4,
  })),
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ orderBy: () => ({ all: () => mocks.rows }) }),
        }),
      }),
    },
    taskCenter: {},
  })),
}));

import { GET, POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "p" }) };

const recipe = {
  name: "英雄高光循环",
  purpose: "ua_creative",
  count: 4,
  variantAxis: "hook",
  aspects: ["16:9", "9:16"],
  locales: ["zh", "en"],
  casting: {
    total: 3,
    leadCount: 1,
    supportCount: 2,
    pool: ["hero-a", "hero-b", "hero-c", "hero-d", "hero-e"],
    rotation: "round_robin",
    seed: "seed-42",
    noRepeatWithinN: 2,
  },
};

/** 以 JSON 体调用真实 POST；参数是 `unknown`，方便塞畸形结构。 */
function createRequest(body: unknown) {
  return new Request("http://localhost/api/projects/p/batches", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("promo batch read model", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [
      { id: "batch-2", name: "第二轮", state: "running", createdAt: 200, updatedAt: 210 },
      { id: "batch-1", name: "第一轮", state: "completed", createdAt: 100, updatedAt: 120 },
    ];
    mocks.createPromoBatchRun.mockReturnValue({ ok: true, value: { id: "batch-3" } });
  });

  it("lists the project's batches so the console is not permanently empty", async () => {
    // `mocks.rows` 已按 `createdAt` 倒序给出，断言的就是路由原样返回这个顺序。
    const response = await GET(new Request("http://localhost/api/projects/p/batches"), ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { batches: Array<{ id: string }> };
    expect(body.batches.map((batch) => batch.id)).toEqual(["batch-2", "batch-1"]);
  });

  it("returns the stage matrix and reconciliation for one batch", async () => {
    mocks.readPromoBatchView.mockReturnValue({ batchId: "batch-1", clips: [] });
    mocks.loopReconciliation.mockReturnValue({ requestedCount: 4, succeeded: 3 });

    const response = await GET(
      new Request("http://localhost/api/projects/p/batches?batchId=batch-1"),
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      view: { batchId: string };
      reconciliation: { requestedCount: number };
    };
    expect(body.view.batchId).toBe("batch-1");
    expect(body.reconciliation.requestedCount).toBe(4);
    expect(mocks.readPromoBatchView).toHaveBeenCalledWith(expect.anything(), "p", "batch-1");
  });

  it("404s an unknown batch instead of returning an empty view", async () => {
    mocks.readPromoBatchView.mockReturnValue(null);
    const response = await GET(
      new Request("http://localhost/api/projects/p/batches?batchId=missing"),
      ctx,
    );
    expect(response.status).toBe(404);
  });
});

describe("promo batch casting freeze", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [];
    mocks.createPromoBatchRun.mockReturnValue({ ok: true, value: { id: "batch-3" } });
  });

  it("resolves the casting plan once and freezes it with the batch", async () => {
    // 配方要 4 条片段、每条 3 人（1 主演 + 2 配角），所以冻结下来的 lineups 长度与人数都应如此。
    const response = await POST(
      createRequest({
        mode: "existing",
        episodeIds: ["ep-1"],
        params: {
          aspects: ["16:9", "9:16"],
          modelTier: "preview",
          candidatesPerTrack: 1,
          maxRetries: 2,
          concurrency: 1,
        },
        recipe,
      }),
      ctx,
    );

    expect(response.status).toBe(201);
    const params = mocks.createPromoBatchRun.mock.calls[0]?.[2]?.params as {
      castingPlan?: {
        lineups: Array<{ leadId: string; supportIds: string[]; characterIds: string[] }>;
        audit: { seed: string; rotation: string; resultDigest: string };
      };
      recipe?: { count: number };
    };

    expect(params.recipe?.count).toBe(4);
    expect(params.castingPlan?.lineups).toHaveLength(4);
    for (const lineup of params.castingPlan?.lineups ?? []) {
      expect(lineup.supportIds).toHaveLength(2);
      expect(lineup.characterIds).toHaveLength(3);
      expect(lineup.characterIds[0]).toBe(lineup.leadId);
    }
    expect(params.castingPlan?.audit.seed).toBe("seed-42");
    expect(params.castingPlan?.audit.rotation).toBe("round_robin");
  });

  it("replays an identical lineup sequence for the same seed", async () => {
    // 同一份 body 提交两次，比较两次冻结进批次的 `resultDigest`：相同即证明选角可重放。
    const digests: string[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      mocks.createPromoBatchRun.mockClear();
      await POST(
        createRequest({
          mode: "existing",
          episodeIds: ["ep-1"],
          params: {
            aspects: ["16:9"],
            modelTier: "preview",
            candidatesPerTrack: 1,
            maxRetries: 2,
            concurrency: 1,
          },
          recipe,
        }),
        ctx,
      );
      const params = mocks.createPromoBatchRun.mock.calls[0]?.[2]?.params as {
        castingPlan?: { audit: { resultDigest: string } };
      };
      digests.push(params.castingPlan?.audit.resultDigest ?? "");
    }
    expect(digests[0]).toBe(digests[1]);
    expect(digests[0]).not.toBe("");
  });

  it("rejects an impossible casting rule with its deterministic code", async () => {
    // 池子只剩 1 人而规则要求每条 3 人：校验器被打桩为通过，冲突由真实选角实现抛出。
    const response = await POST(
      createRequest({
        mode: "existing",
        episodeIds: ["ep-1"],
        params: {
          aspects: ["16:9"],
          modelTier: "preview",
          candidatesPerTrack: 1,
          maxRetries: 2,
          concurrency: 1,
        },
        recipe: { ...recipe, casting: { ...recipe.casting, pool: ["only-one"] } },
      }),
      ctx,
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("casting_pool_insufficient");
    expect(mocks.createPromoBatchRun).not.toHaveBeenCalled();
  });
});
