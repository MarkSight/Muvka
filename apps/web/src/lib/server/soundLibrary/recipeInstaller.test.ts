/**
 * 内置配方渲染入库（D-412 / D-414）：按配方渲染 → 规范化 → 测量判定 → 登记素材库条目。
 *
 * 规格：
 *   1. 渲染入库：每条配方一个媒体版本（落 `library` 分类）加一条 `procedural` 条目，带配方 id / 版本、授权 `own`、
 *      层 / 类别 / 可循环 / 标题键，技术判定通过则 `passed`。
 *   2. 幂等：同配方同版本已有条目就跳过，不再渲染。
 *   3. 判定不通过：条目照样登记但 `qaState = failed` 并带错误码（不入可选池，也不会被反复重渲）。
 *   4. 只装指定的配方；未知配方 id 带码拒绝，什么都不做。
 * 替身：ffmpeg 执行器写占位文件、测量函数按层给出一份合格的测量结果（真实渲染与测量由 `builtinRecipes.test` 覆盖）。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeForProvider, mediaAssetVersions, soundLibraryEntries } from "@markartland/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeVoiceDb } from "../__fixtures__/voiceWorkerKit";
import { BUILTIN_SOUND_RECIPES, type BuiltinSoundRecipe } from "./builtinRecipes";
import { installBuiltinRecipes } from "./recipeInstaller";
import type { SoundMeasurement } from "./soundMeasure";

const dataRoot = mkdtempSync(join(tmpdir(), "recipe-installer-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

const context = {
  projectId: "prj_1",
  actor: "worker" as const,
  source: "task" as const,
  operationId: "op_install",
};

const recipe = (layer: "ambient" | "sfx" | "music") =>
  BUILTIN_SOUND_RECIPES.find((r) => r.layer === layer && r.category !== "music.hook_sting");
const AMBIENT = recipe("ambient");
const SFX = recipe("sfx");
const STING = BUILTIN_SOUND_RECIPES.find((r) => r.category === "music.hook_sting");
if (!AMBIENT || !SFX || !STING) throw new Error("builtin recipes missing a layer");

/** 一份对该配方合格的测量结果。 */
function passingMeasurement(
  layer: string,
  loopable: boolean,
  durationMs: number,
): SoundMeasurement {
  return {
    durationMs,
    sampleRateHz: 48_000,
    channels: layer === "sfx" ? 1 : 2,
    codec: "pcm_s16le",
    integratedLufs: layer === "music" ? -20 : -28,
    loudnessRangeLu: 3,
    truePeakDb: -3,
    samplePeakDb: layer === "sfx" ? -6 : -3.5,
    rmsDb: -30,
    crestFactorDb: 20,
    dcOffset: 0,
    clippedSamples: 0,
    leadingSilenceMs: 0,
    trailingSilenceMs: 0,
    spectralCentroidHz: 1000,
    spectralSpreadHz: 500,
    spectralFlatness: 0.5,
    loop: loopable
      ? { windowMs: 200, rmsDiffDb: 0.5, centroidDiffRatio: 0.05, seamPeakJumpDb: 0.2 }
      : null,
  };
}

function setup(
  overrides: {
    measure?: (path: string, ctx: { recipe: BuiltinSoundRecipe }) => Promise<SoundMeasurement>;
  } = {},
) {
  const db = makeVoiceDb([]);
  const calls: string[][] = [];
  const deps = {
    runFfmpeg: vi.fn(async (args: string[]) => {
      calls.push(args);
      writeFileSync(args[args.length - 1] as string, `wav ${calls.length}`);
    }),
    measure: vi.fn(
      overrides.measure ??
        (async (_path: string, { recipe }: { recipe: BuiltinSoundRecipe }) =>
          passingMeasurement(recipe.layer, recipe.loopable, recipe.durationMs)),
    ),
  };
  return { db, deps, calls };
}

describe("installBuiltinRecipes", () => {
  it("渲染入库：版本落 library 分类，条目是 procedural / own 并带配方 id 与版本", async () => {
    const { db, deps, calls } = setup();

    const result = await installBuiltinRecipes(
      db,
      context,
      { recipeIds: [AMBIENT.id, STING.id], ownerUserId: "usr_1" },
      deps,
    );

    expect(result.installed).toEqual([AMBIENT.id, STING.id]);
    expect(result.failed).toEqual([]);
    const entries = db.select().from(soundLibraryEntries).all();
    expect(entries).toHaveLength(2);
    const bed = entries.find((e) => e.recipeId === AMBIENT.id);
    expect(bed).toMatchObject({
      source: "procedural",
      layer: "ambient",
      category: AMBIENT.category,
      recipeVersion: AMBIENT.version,
      loopable: true,
      qaState: "passed",
      titleKey: AMBIENT.titleKey,
      license: { kind: "own", declaredByUserId: "usr_1" },
    });
    const stored = db
      .select({ dataRef: mediaAssetVersions.dataRef, mediaType: mediaAssetVersions.mediaType })
      .from(mediaAssetVersions)
      .all();
    expect(stored.every((v) => v.mediaType === "audio/wav" && v.dataRef.includes("library"))).toBe(
      true,
    );
    expect(existsSync(materializeForProvider(stored[0]?.dataRef ?? ""))).toBe(true);
    // 每条配方：渲染一次 + 规范化一次。
    expect(calls).toHaveLength(4);
  });

  it("同配方同版本已安装就跳过，不再渲染", async () => {
    const { db, deps, calls } = setup();
    await installBuiltinRecipes(db, context, { recipeIds: [SFX.id], ownerUserId: "usr_1" }, deps);
    const before = calls.length;

    const again = await installBuiltinRecipes(
      db,
      context,
      { recipeIds: [SFX.id], ownerUserId: "usr_1" },
      deps,
    );

    expect(again).toEqual({ installed: [], skipped: [SFX.id], failed: [] });
    expect(calls.length).toBe(before);
    expect(db.select().from(soundLibraryEntries).all()).toHaveLength(1);
  });

  it("判定不通过：条目登记为 failed 并带错误码，不重复渲染", async () => {
    const { db, deps } = setup({
      measure: async (_path, { recipe }) => ({
        ...passingMeasurement(recipe.layer, recipe.loopable, recipe.durationMs),
        clippedSamples: 12,
      }),
    });

    const result = await installBuiltinRecipes(
      db,
      context,
      { recipeIds: [SFX.id], ownerUserId: "usr_1" },
      deps,
    );

    expect(result.installed).toEqual([]);
    expect(result.failed).toEqual([{ recipeId: SFX.id, codes: ["clipping"] }]);
    const entry = db.select().from(soundLibraryEntries).get();
    expect(entry).toMatchObject({ qaState: "failed" });
    expect((entry?.qaReport as { codes: string[] }).codes).toEqual(["clipping"]);
  });

  it("未知配方 id：带码拒绝，什么都不做", async () => {
    const { db, deps, calls } = setup();

    await expect(
      installBuiltinRecipes(db, context, { recipeIds: ["nope.nope"], ownerUserId: "usr_1" }, deps),
    ).rejects.toThrow("sound_recipe_unknown");

    expect(calls).toHaveLength(0);
    expect(db.select().from(soundLibraryEntries).all()).toHaveLength(0);
  });

  it("不指定配方就装全部", async () => {
    const { db, deps } = setup();

    const result = await installBuiltinRecipes(db, context, { ownerUserId: "usr_1" }, deps);

    expect(result.installed.length + result.failed.length).toBe(BUILTIN_SOUND_RECIPES.length);
  });
});
