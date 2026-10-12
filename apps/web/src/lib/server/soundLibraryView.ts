/**
 * 项目音效素材库的列表视图（给 UI 用）：条目带试听路径，内置配方带本项目的安装状态。
 *
 * 数据通道：`sound-library` 路由 → 本模块 → `soundLibraryCommands` 的查询 + 内置配方表（只读）。
 * 边界：只读；条目隔离由命令层的 `projectId` 条件保证。内置配方的渲染入库不在这里（见素材库安装入口）。
 */
import { type MarkArtLandDb, mediaAssetVersions } from "@markartland/db";
import type { SoundLibraryLayer } from "@markartland/shared";
import { inArray } from "drizzle-orm";
import type { OperationContext } from "./dataObjects/contracts";
import { listSoundEntries } from "./dataObjects/soundLibraryCommands";
import { BUILTIN_SOUND_RECIPES } from "./soundLibrary/builtinRecipes";

export interface SoundLibraryFilter {
  layer?: SoundLibraryLayer;
  category?: string;
  state?: "active" | "retired";
}

export function listSoundLibraryView(
  db: MarkArtLandDb,
  context: OperationContext,
  filter: SoundLibraryFilter = {},
) {
  const entries = listSoundEntries(db, context, filter);
  const versionIds = [...new Set(entries.map((entry) => entry.mediaVersionId))];
  const pathByVersion = new Map(
    (versionIds.length
      ? db
          .select({ id: mediaAssetVersions.id, dataRef: mediaAssetVersions.dataRef })
          .from(mediaAssetVersions)
          .where(inArray(mediaAssetVersions.id, versionIds))
          .all()
      : []
    ).map((row) => [row.id, row.dataRef]),
  );
  return entries.map((entry) => ({
    ...entry,
    mediaPath: pathByVersion.get(entry.mediaVersionId) ?? null,
  }));
}

/** 内置配方的安装状态：同配方同版本存在 active 条目才算已安装（配方升版本 = 新条目，需要重新安装）。 */
export function listBuiltinRecipeStatus(db: MarkArtLandDb, context: OperationContext) {
  const installed = new Map(
    listSoundEntries(db, context, { state: "active" }).flatMap((entry) =>
      entry.recipeId ? [[`${entry.recipeId}@${entry.recipeVersion}`, entry] as const] : [],
    ),
  );
  return BUILTIN_SOUND_RECIPES.map((recipe) => {
    const entry = installed.get(`${recipe.id}@${recipe.version}`);
    return {
      id: recipe.id,
      version: recipe.version,
      layer: recipe.layer,
      category: recipe.category,
      titleKey: recipe.titleKey,
      durationMs: recipe.durationMs,
      loopable: recipe.loopable,
      installed: Boolean(entry),
      entryId: entry?.id ?? null,
    };
  });
}
