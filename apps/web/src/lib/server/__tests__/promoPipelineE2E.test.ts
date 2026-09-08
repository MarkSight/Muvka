import { join } from "node:path";
import { createDb, eq, projects, promoBatchRuns, runMigrations, users } from "@markartland/db";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createPromoBatchRun,
  isLegacyBatch,
  isProductionRunBatch,
} from "../dataObjects/promoBatchCommands";
import { type PromoBatchPipelineResult, createPromoBatchPipeline } from "../promoClipPipeline";

function makeTestDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "u_e2e", name: "User", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "p_e2e",
      userId: "u_e2e",
      name: "E2E Promo",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

type PromoTrack = {
  aspect: "16:9" | "9:16";
  selectedCandidateId: string;
};

type PromoRecipe = {
  id: string;
  title: string;
  aspects: PromoTrack[];
};

type PromoFixture = {
  project: { id: string; scenario: "game_promo"; intro: string };
  threeViewAssets: Array<{ id: string; path: string; kind: "three_view" }>;
  recipes: PromoRecipe[];
};

type HarnessClipState = {
  phase1: "pending" | "running" | "completed" | "blocked";
  phase2: "pending" | "running" | "completed" | "blocked";
  blockedReason?: string;
  retryCount: number;
};

type HarnessResult = Omit<PromoBatchPipelineResult, "clips"> & {
  clips: Record<string, HarnessClipState>;
};

type MockVideoCall = { clipId: string; aspect: PromoTrack["aspect"] };

const fixture: PromoFixture = {
  project: {
    id: "game-promo-e2e",
    scenario: "game_promo",
    intro:
      "一款关于失落王朝与命运卡牌的策略冒险游戏，玩家收集英雄、组合卡组、探索遗迹，并在每次抉择中改变战局。".repeat(
        3,
      ),
  },
  threeViewAssets: Array.from({ length: 6 }, (_, index) => ({
    id: `character-three-view-${index + 1}`,
    path: `/fixtures/character-${index + 1}.png`,
    kind: "three_view" as const,
  })),
  recipes: [
    {
      id: "clip-1",
      title: "英雄集结",
      aspects: [
        { aspect: "16:9", selectedCandidateId: "clip-1-landscape" },
        { aspect: "9:16", selectedCandidateId: "clip-1-portrait" },
      ],
    },
    {
      id: "clip-2",
      title: "遗迹之门",
      aspects: [{ aspect: "16:9", selectedCandidateId: "clip-2-landscape" }],
    },
    {
      id: "clip-3",
      title: "命运翻牌",
      aspects: [{ aspect: "16:9", selectedCandidateId: "clip-3-landscape" }],
    },
  ],
};

function runHarness(): Promise<{
  result: HarnessResult;
  videoCalls: MockVideoCall[];
  textCallCount: number;
}> {
  const videoCalls: MockVideoCall[] = [];
  let textCallCount = 0;
  let clip2VideoAttempts = 0;

  const textProvider = {
    generate(task: { clipId: string; stage: string }) {
      textCallCount += 1;
      return `mock-text:${task.clipId}:${task.stage}`;
    },
  };
  const videoProvider = {
    generate(task: { clipId: string; aspect: PromoTrack["aspect"] }) {
      videoCalls.push(task);
      if (task.clipId === "clip-2") {
        clip2VideoAttempts += 1;
        if (clip2VideoAttempts === 1) {
          throw Object.assign(new Error("bad gateway"), { status: 502 });
        }
      }
      if (task.clipId === "clip-3") throw new Error("model_not_configured");
      return `mock-video:${task.clipId}:${task.aspect}`;
    },
  };

  const pipeline = createPromoBatchPipeline({
    clips: fixture.recipes.map((recipe) => ({ clipId: recipe.id })),
    maxRetries: 2,
    providerFor: () => ({ provider: "remote" as const }),
    runTask: (task) => {
      if (task.type === "creative_document_generation" || task.type === "prompt_generation") {
        textProvider.generate(task);
        return;
      }
      if (task.stage !== "ai_video") return;
      const recipe = fixture.recipes.find((candidate) => candidate.id === task.clipId);
      if (!recipe) throw new Error(`recipe_missing:${task.clipId}`);
      for (const track of recipe.aspects) {
        videoProvider.generate({ clipId: task.clipId, aspect: track.aspect });
      }
    },
  });

  return pipeline.run().then((result) => ({
    result: result as HarnessResult,
    videoCalls,
    textCallCount,
  }));
}

describe("E-05 legacy vs new batch flow", () => {
  it("creates a legacy batch without production run binding", () => {
    const db = makeTestDb();
    const context = {
      projectId: "p_e2e",
      actor: "user" as const,
      source: "api" as const,
      operationId: "op-legacy",
    };
    // Use confirmed so continuity doesn't block
    const result = createPromoBatchRun(db, context, {
      id: "e2e_legacy_batch",
      params: { mode: "generate", count: 3 },
      confirmed: true,
    });
    expect(result).toMatchObject({ ok: true });
    const saved = db
      .select()
      .from(promoBatchRuns)
      .where(eq(promoBatchRuns.id, "e2e_legacy_batch"))
      .get();
    expect(isLegacyBatch(saved!)).toBe(true);
    expect(isProductionRunBatch(saved!)).toBe(false);
    expect(saved?.params).not.toHaveProperty("productionRunId");
    expect(saved?.params).not.toHaveProperty("pipelineVersion");
  });

  it("creates a production-run batch with pipelineVersion and productionRunId", () => {
    const db = makeTestDb();
    const context = {
      projectId: "p_e2e",
      actor: "user" as const,
      source: "api" as const,
      operationId: "op-prod",
    };
    const result = createPromoBatchRun(db, context, {
      id: "e2e_prod_batch",
      params: { mode: "generate", count: 5 },
      pipelineVersion: "2.0",
      productionRunId: "run_e2e_prod_1",
      confirmed: true,
    });
    expect(result).toMatchObject({ ok: true });
    const saved = db
      .select()
      .from(promoBatchRuns)
      .where(eq(promoBatchRuns.id, "e2e_prod_batch"))
      .get();
    expect(isLegacyBatch(saved!)).toBe(false);
    expect(isProductionRunBatch(saved!)).toBe(true);
    expect(saved?.params).toMatchObject({
      pipelineVersion: "2.0",
      productionRunId: "run_e2e_prod_1",
    });
  });

  it("rejects production batch without productionRunId", () => {
    const db = makeTestDb();
    const context = {
      projectId: "p_e2e",
      actor: "user" as const,
      source: "api" as const,
      operationId: "op-reject",
    };
    const result = createPromoBatchRun(db, context, {
      id: "e2e_rejected_batch",
      params: {},
      pipelineVersion: "2.0",
      confirmed: true,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "invalid_input",
      message: "production batches must specify a productionRunId",
    });
  });
});

describe("game promo three-clip pipeline e2e harness", () => {
  let harness: Awaited<ReturnType<typeof runHarness>>;

  beforeAll(async () => {
    harness = await runHarness();
  });

  it("第一片段保留 16:9 与 9:16 两条已选定轨道", () => {
    expect(fixture.project.scenario).toBe("game_promo");
    expect(fixture.threeViewAssets).toHaveLength(6);
    expect(fixture.recipes).toHaveLength(3);
    expect(fixture.recipes[0]?.aspects).toEqual([
      { aspect: "16:9", selectedCandidateId: "clip-1-landscape" },
      { aspect: "9:16", selectedCandidateId: "clip-1-portrait" },
    ]);
    expect(harness.videoCalls.filter((call) => call.clipId === "clip-1")).toEqual([
      { clipId: "clip-1", aspect: "16:9" },
      { clipId: "clip-1", aspect: "9:16" },
    ]);
  });

  it("第二片段的视频 502 只重试一次并成功", () => {
    expect(harness.videoCalls.filter((call) => call.clipId === "clip-2")).toHaveLength(2);
    expect(harness.result.clips["clip-2"]).toMatchObject({
      phase1: "completed",
      phase2: "completed",
      retryCount: 1,
    });
  });

  it("三片段批次以 completed_with_failures 结束", () => {
    expect(harness.result.terminalState).toBe("completed_with_failures");
  });

  it("第三片段显示可读 blockedReason 且 retryCount 保持 0", () => {
    expect(harness.result.clips["clip-3"]).toMatchObject({
      phase1: "completed",
      phase2: "blocked",
      blockedReason: "model_not_configured",
      retryCount: 0,
    });
    expect(harness.textCallCount).toBeGreaterThan(0);
  });
});
