/**
 * 内置音效配方渲染任务 worker（D-412）：把任务 payload 交给配方安装器，项目归属与取消语义在这一层。
 *
 * 规格：
 *   1. `payload.recipeIds` 指定的配方被渲染入库；为空数组 = 全部内置配方。
 *   2. 条目的授权声明人是项目所有者（任务由用户在素材库页触发，素材库是用户的）。
 *   3. 已取消的任务不渲染任何配方，抛 `cancelled`。
 * 替身：ffmpeg 与测量走安装器的注入点（真实渲染见 `builtinRecipes.test`）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { soundLibraryEntries } from "@markartland/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeVoiceDb, voiceTask } from "./__fixtures__/voiceWorkerKit";
import { BUILTIN_SOUND_RECIPES, type BuiltinSoundRecipe } from "./soundLibrary/builtinRecipes";
import type { SoundMeasurement } from "./soundLibrary/soundMeasure";
import { runSoundRecipeRender } from "./workers";

const dataRoot = mkdtempSync(join(tmpdir(), "worker-sound-recipe-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

function passing(recipe: BuiltinSoundRecipe): SoundMeasurement {
  return {
    durationMs: recipe.durationMs,
    sampleRateHz: 48_000,
    channels: recipe.layer === "sfx" ? 1 : 2,
    codec: "pcm_s16le",
    integratedLufs: recipe.layer === "music" ? -20 : -28,
    loudnessRangeLu: 3,
    truePeakDb: -3,
    samplePeakDb: recipe.layer === "sfx" ? -6 : -3.5,
    rmsDb: -30,
    crestFactorDb: 20,
    dcOffset: 0,
    clippedSamples: 0,
    leadingSilenceMs: 0,
    trailingSilenceMs: 0,
    spectralCentroidHz: 1000,
    spectralSpreadHz: 500,
    spectralFlatness: 0.5,
    loop: recipe.loopable
      ? { windowMs: 200, rmsDiffDb: 0.5, centroidDiffRatio: 0.05, seamPeakJumpDb: 0.2 }
      : null,
  };
}

const deps = () => ({
  runFfmpeg: vi.fn(async (args: string[]) => {
    writeFileSync(args[args.length - 1] as string, "wav");
  }),
  measure: vi.fn(async (_path: string, { recipe }: { recipe: BuiltinSoundRecipe }) =>
    passing(recipe),
  ),
});

const task = (payload: Record<string, unknown>) =>
  voiceTask("sound_recipe_render", { kind: "sound_library", id: "prj_1" }, "", payload);

describe("runSoundRecipeRender", () => {
  it("指定配方就只装这些，授权声明人是项目所有者", async () => {
    const db = makeVoiceDb([]);
    const ids = BUILTIN_SOUND_RECIPES.slice(0, 2).map((recipe) => recipe.id);

    await runSoundRecipeRender(db, task({ recipeIds: ids }), undefined, deps());

    const entries = db.select().from(soundLibraryEntries).all();
    expect(entries.map((entry) => entry.recipeId).sort()).toEqual([...ids].sort());
    expect(entries.every((entry) => entry.license.declaredByUserId === "usr_1")).toBe(true);
  });

  it("recipeIds 为空 = 全部内置配方", async () => {
    const db = makeVoiceDb([]);

    await runSoundRecipeRender(db, task({ recipeIds: [] }), undefined, deps());

    expect(db.select().from(soundLibraryEntries).all()).toHaveLength(BUILTIN_SOUND_RECIPES.length);
  });

  it("已取消：不渲染任何配方", async () => {
    const db = makeVoiceDb([]);
    const injected = deps();
    const controller = new AbortController();
    controller.abort();

    await expect(
      runSoundRecipeRender(db, task({ recipeIds: [] }), controller.signal, injected),
    ).rejects.toThrow("cancelled");

    expect(injected.runFfmpeg).not.toHaveBeenCalled();
  });
});
