import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { type StorageCategory, storeRemoteAsset } from "./storage";

interface MigrationResult {
  migrated: number;
  failed: number;
}

type Table =
  | typeof assets
  | typeof derivedAssets
  | typeof storyboards
  | typeof imageFlows
  | typeof videoTracks
  | typeof videoCandidates;

interface RemoteMediaField {
  table: Table;
  id: AnySQLiteColumn;
  key: string;
  column: AnySQLiteColumn;
  category: StorageCategory | ((row: Record<string, unknown>) => StorageCategory);
}

const REMOTE_RE = /^https?:|^data:/i;
const DOWNLOAD_TIMEOUT_MS = 30_000;

const FIELDS: RemoteMediaField[] = [
  {
    table: assets,
    id: assets.id,
    key: "generatedImagePath",
    column: assets.generatedImagePath,
    category: "images",
  },
  {
    table: assets,
    id: assets.id,
    key: "referenceImagePath",
    column: assets.referenceImagePath,
    category: "images",
  },
  {
    table: assets,
    id: assets.id,
    key: "filePath",
    column: assets.filePath,
    category: (row) => (row.type === "audio" ? "audio" : row.type === "clip" ? "videos" : "images"),
  },
  {
    table: derivedAssets,
    id: derivedAssets.id,
    key: "generatedImagePath",
    column: derivedAssets.generatedImagePath,
    category: "images",
  },
  {
    table: derivedAssets,
    id: derivedAssets.id,
    key: "referenceImagePath",
    column: derivedAssets.referenceImagePath,
    category: "images",
  },
  {
    table: storyboards,
    id: storyboards.id,
    key: "imagePath",
    column: storyboards.imagePath,
    category: "images",
  },
  {
    table: imageFlows,
    id: imageFlows.id,
    key: "resultImagePath",
    column: imageFlows.resultImagePath,
    category: "images",
  },
  {
    table: videoTracks,
    id: videoTracks.id,
    key: "storyboardImagePath",
    column: videoTracks.storyboardImagePath,
    category: "images",
  },
  {
    table: videoTracks,
    id: videoTracks.id,
    key: "lastFrameImagePath",
    column: videoTracks.lastFrameImagePath,
    category: "images",
  },
  {
    table: videoCandidates,
    id: videoCandidates.id,
    key: "filePath",
    column: videoCandidates.filePath,
    category: "videos",
  },
];

function isRemoteMedia(value: unknown): value is string {
  return typeof value === "string" && REMOTE_RE.test(value);
}

/**
 * One-shot maintenance helper for media generated before local object storage
 * was enforced. It keeps the UI/storage stats honest by rewriting persisted
 * remote URLs to the locally cached object path.
 */
export async function migrateRemoteMediaToStorage(db: MarkArtLandDb): Promise<MigrationResult> {
  let migrated = 0;
  let failed = 0;

  for (const field of FIELDS) {
    const rows = db.select().from(field.table).all() as Record<string, unknown>[];
    const idName = field.id.name;

    for (const row of rows) {
      const value = row[field.key];
      if (!isRemoteMedia(value)) continue;
      const category = typeof field.category === "function" ? field.category(row) : field.category;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      try {
        const localPath = await storeRemoteAsset(db, value, category, controller.signal);
        db.update(field.table)
          .set({ [field.key]: localPath })
          .where(eq(field.id, row[idName] as string))
          .run();
        migrated += 1;
      } catch {
        failed += 1;
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  return { migrated, failed };
}
