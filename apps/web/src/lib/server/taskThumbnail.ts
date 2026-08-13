import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { inArray } from "drizzle-orm";

type ThumbnailKind = "asset" | "derived_asset" | "storyboard" | "video_track";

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
      console.error(`[taskThumbnail] failed to resolve ${kind} thumbnails`, error);
    }
  }

  return thumbnails;
}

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

function isThumbnailKind(kind: string): kind is ThumbnailKind {
  return (
    kind === "asset" || kind === "derived_asset" || kind === "storyboard" || kind === "video_track"
  );
}
