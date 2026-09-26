/**
 * 任务列表的缩略图解析：按 `relatedObject` 批量取资产/分镜/轨道的图片路径，挂到任务行上。
 *
 * 数据来源：基础资产依次回退 `generatedImagePath` → `referenceImagePath`；衍生资产用生成图；
 * 分镜用分镜图；视频轨用分镜图（storyboardImagePath）。
 * 边界：只查图，不生成也不下载；查不到的条目在返回 Map 里是 `null`。
 * 降级：某一类查询失败时只跳过该类，其他类照常返回，任务列表不会因为一张图查不到就整体失败。
 * 返回的 Map 一定包含每个传入任务 id 的键（值可能为 `null`）。
 */
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { inArray } from "drizzle-orm";

/** 有缩略图的 relatedObject 类型；其余类型（`generation_request`、`novel` 等）没有图。 */
type ThumbnailKind = "asset" | "derived_asset" | "storyboard" | "video_track";

/**
 * 返回 taskId → 图片路径（或 `null`）的 Map。
 * 同一目标对象上的多个任务共享一次查询；每类分别 try/catch，互不影响。
 */
export function resolveTaskThumbnails(
  db: MarkArtLandDb,
  rows: TaskRow[],
): Map<string, string | null> {
  const thumbnails = new Map<string, string | null>(rows.map((row) => [row.id, null]));
  const groups = new Map<ThumbnailKind, Map<string, string[]>>();

  for (const row of rows) {
    const relatedObject = row.relatedObject;
    if (!relatedObject || !isThumbnailKind(relatedObject.kind) || !relatedObject.id) continue;

    let byObjectId = groups.get(relatedObject.kind);
    if (!byObjectId) {
      byObjectId = new Map();
      groups.set(relatedObject.kind, byObjectId);
    }
    const taskIds = byObjectId.get(relatedObject.id) ?? [];
    taskIds.push(row.id);
    byObjectId.set(relatedObject.id, taskIds);
  }

  for (const [kind, byObjectId] of groups) {
    try {
      const pathsByObjectId = queryThumbnailPaths(db, kind, [...byObjectId.keys()]);
      for (const [objectId, taskIds] of byObjectId) {
        const path = pathsByObjectId.get(objectId) ?? null;
        for (const taskId of taskIds) thumbnails.set(taskId, path);
      }
    } catch (error) {
      // 缩略图是装饰性数据：查失败只丢这一类，不能让任务列表整体报错。
      console.error(`[taskThumbnail] failed to resolve ${kind} thumbnails`, error);
    }
  }

  return thumbnails;
}

/**
 * 按类型批量查图片路径，返回 objectId → 路径（查不到就没有这个键）。
 * 每类只取一个图片列，基础资产额外做一次 generated → reference 的回退。
 */
function queryThumbnailPaths(
  db: MarkArtLandDb,
  kind: ThumbnailKind,
  ids: string[],
): Map<string, string | null> {
  switch (kind) {
    case "asset": {
      const rows = db
        .select({
          id: assets.id,
          generatedImagePath: assets.generatedImagePath,
          referenceImagePath: assets.referenceImagePath,
        })
        .from(assets)
        .where(inArray(assets.id, ids))
        .all();
      return new Map(
        rows.map((row) => [row.id, row.generatedImagePath ?? row.referenceImagePath ?? null]),
      );
    }
    case "derived_asset": {
      const rows = db
        .select({ id: derivedAssets.id, generatedImagePath: derivedAssets.generatedImagePath })
        .from(derivedAssets)
        .where(inArray(derivedAssets.id, ids))
        .all();
      return new Map(rows.map((row) => [row.id, row.generatedImagePath || null]));
    }
    case "storyboard": {
      const rows = db
        .select({ id: storyboards.id, imagePath: storyboards.imagePath })
        .from(storyboards)
        .where(inArray(storyboards.id, ids))
        .all();
      return new Map(rows.map((row) => [row.id, row.imagePath || null]));
    }
    case "video_track": {
      const rows = db
        .select({ id: videoTracks.id, storyboardImagePath: videoTracks.storyboardImagePath })
        .from(videoTracks)
        .where(inArray(videoTracks.id, ids))
        .all();
      return new Map(rows.map((row) => [row.id, row.storyboardImagePath || null]));
    }
  }
}

/** `relatedObject.kind` 是否是有缩略图的类型（类型收窄用）。 */
function isThumbnailKind(kind: string): kind is ThumbnailKind {
  return (
    kind === "asset" || kind === "derived_asset" || kind === "storyboard" || kind === "video_track"
  );
}
