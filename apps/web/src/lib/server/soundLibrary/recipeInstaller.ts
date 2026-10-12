/**
 * 内置配方渲染入库（D-412 / D-414）：把 `builtinRecipes` 里的程序化配方渲染成真实音频并登记进项目素材库。
 *
 * 数据通道：配方 → `buildBuiltinSoundArgs` 渲染原始 wav（`intermediate`）→ `measureSoundFile` 测量 →
 * `computeNormalizeGainDb` + `buildNormalizeFfmpegArgs` 规范化到 `library` 分类 → 再测一次 → `judgeSoundAsset`
 * 判定 → `materializeMediaVersion` 登记版本 → `registerSoundEntry` 登记条目（`source = procedural`，授权 `own`）。
 * 幂等：同配方同版本已有条目就跳过（含判定失败的条目，不反复重渲）；配方升版本是新条目。
 * 判定不通过：条目照样登记但 `qaState = failed` 并带错误码，不入可选池；听感由人工听审定夺。
 * 边界：渲染与测量都经注入点，测试不碰真实二进制；ffmpeg 不可用时抛出，调用方（任务 worker）据此失败。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type MarkArtLandDb, toDataRef } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { OperationContext } from "../dataObjects/contracts";
import { materializeMediaVersion } from "../dataObjects/mediaVersionCommands";
import { listSoundEntries, registerSoundEntry } from "../dataObjects/soundLibraryCommands";
import { runFfmpeg } from "../ffmpeg";
import { discardStoredFile, storageRoot } from "../storage";
import {
  BUILTIN_SOUND_RECIPES,
  type BuiltinSoundRecipe,
  buildBuiltinSoundArgs,
} from "./builtinRecipes";
import { judgeSoundAsset } from "./soundAssetQa";
import { type SoundMeasurement, measureSoundFile } from "./soundMeasure";
import { buildNormalizeFfmpegArgs, computeNormalizeGainDb } from "./soundNormalize";

export interface RecipeInstallerDeps {
  /** 渲染 / 规范化用的 ffmpeg 执行器；默认 {@link runFfmpeg}。 */
  runFfmpeg?: (args: string[]) => Promise<unknown>;
  /** 测量一个文件；默认 {@link measureSoundFile}，可循环素材测循环接缝。 */
  measure?: (path: string, context: { recipe: BuiltinSoundRecipe }) => Promise<SoundMeasurement>;
}

export interface RecipeInstallResult {
  /** 渲染并通过判定、已登记的配方 id。 */
  installed: string[];
  /** 已有同版本条目而跳过的配方 id。 */
  skipped: string[];
  /** 渲染了但判定不通过（已登记为 failed 条目）的配方及原因码。 */
  failed: { recipeId: string; codes: string[] }[];
}

/**
 * 渲染并登记配方；`recipeIds` 缺省为全部内置配方，含未知 id 时在做任何事之前抛 `sound_recipe_unknown`。
 * `ownerUserId` 是媒体版本的归属用户，也是授权声明人。
 */
export async function installBuiltinRecipes(
  db: MarkArtLandDb,
  context: OperationContext,
  input: { recipeIds?: readonly string[]; ownerUserId: string; signal?: AbortSignal },
  deps: RecipeInstallerDeps = {},
): Promise<RecipeInstallResult> {
  const recipes = input.recipeIds
    ? input.recipeIds.map((id) => {
        const found = BUILTIN_SOUND_RECIPES.find((recipe) => recipe.id === id);
        if (!found) throw new Error(`sound_recipe_unknown: ${id}`);
        return found;
      })
    : [...BUILTIN_SOUND_RECIPES];
  const run = deps.runFfmpeg ?? ((args: string[]) => runFfmpeg(args));
  const measure =
    deps.measure ??
    ((path: string, { recipe }: { recipe: BuiltinSoundRecipe }) =>
      measureSoundFile(path, { loop: recipe.layer !== "sfx" && recipe.loopable }));
  const installedKeys = new Set(
    listSoundEntries(db, context).flatMap((entry) =>
      entry.recipeId ? [`${entry.recipeId}@${entry.recipeVersion}`] : [],
    ),
  );
  const result: RecipeInstallResult = { installed: [], skipped: [], failed: [] };

  for (const recipe of recipes) {
    if (input.signal?.aborted) throw new Error("cancelled");
    if (installedKeys.has(`${recipe.id}@${recipe.version}`)) {
      result.skipped.push(recipe.id);
      continue;
    }
    const root = storageRoot(db);
    const rawDirectory = join(root, "intermediate");
    const libraryDirectory = join(root, "library");
    mkdirSync(rawDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(libraryDirectory, { recursive: true, mode: 0o700 });
    const rawPath = join(rawDirectory, `${newId("obj")}.wav`);
    const outputPath = join(libraryDirectory, `${newId("obj")}.wav`);
    const rawRef = toDataRef(rawPath);
    const outputRef = toDataRef(outputPath);
    try {
      await run(buildBuiltinSoundArgs(recipe, rawPath));
      const raw = await measure(rawPath, { recipe });
      const normalize = buildNormalizeFfmpegArgs(
        rawPath,
        outputPath,
        computeNormalizeGainDb(recipe.layer, raw),
      );
      // 音效统一单声道（入库校验要求），与上传路径同一口径。
      await run(
        recipe.layer === "sfx" ? [...normalize.slice(0, -1), "-ac", "1", outputPath] : normalize,
      );
      const measurement = await measure(outputPath, { recipe });
      const verdict = judgeSoundAsset({
        layer: recipe.layer,
        loopable: recipe.loopable,
        category: recipe.category,
        measurement,
      });

      const bytes = readFileSync(outputPath);
      const version = materializeMediaVersion(db, {
        ownerUserId: input.ownerUserId,
        dataRef: outputRef,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: statSync(outputPath).size,
        mediaKind: "audio",
        mediaType: "audio/wav",
        displayName: recipe.id,
        durationMs: Math.round(measurement.durationMs),
        audioSampleRateHz: measurement.sampleRateHz,
        audioChannels: measurement.channels,
      });
      // 命中去重时库里已有同字节版本，刚写的文件是多余的。
      if (version.dataRef !== outputRef) discardStoredFile(outputRef);

      const registered = registerSoundEntry(db, context, {
        mediaVersionId: version.id,
        layer: recipe.layer,
        category: recipe.category,
        source: "procedural",
        license: { kind: "own", declaredByUserId: input.ownerUserId, declaredAt: now() },
        tags: recipe.tags,
        titleKey: recipe.titleKey,
        durationMs: Math.round(measurement.durationMs),
        loopable: recipe.loopable,
        loopStartMs: recipe.loopable ? 0 : null,
        loopEndMs: recipe.loopable ? Math.round(measurement.durationMs) : null,
        integratedLufs: measurement.integratedLufs,
        truePeakDb: measurement.truePeakDb,
        sampleRateHz: measurement.sampleRateHz,
        channels: measurement.channels,
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        qaState: verdict.state,
        qaReport: { codes: verdict.codes, measurement },
      });
      if (!registered.ok) throw new Error(registered.message);
      if (verdict.state === "passed") result.installed.push(recipe.id);
      else result.failed.push({ recipeId: recipe.id, codes: verdict.codes });
    } catch (error) {
      discardStoredFile(outputRef);
      throw error;
    } finally {
      discardStoredFile(rawRef);
    }
  }
  return result;
}
