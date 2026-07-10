import { isAbsolute } from "node:path";
import {
  type MarkArtLandDb,
  agentSessions,
  assets,
  derivedAssets,
  imageFlows,
  normalizeStoredRef,
  skillRegistry,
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
  quarantined?: number;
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
    table: storyboards,
    id: storyboards.id,
    key: "audioPath",
    column: storyboards.audioPath,
    category: "audio",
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

interface StoredRefField {
  table: Table;
  id: AnySQLiteColumn;
  key: string;
}

const STORED_REF_FIELDS: StoredRefField[] = [
  { table: assets, id: assets.id, key: "generatedImagePath" },
  { table: assets, id: assets.id, key: "referenceImagePath" },
  { table: assets, id: assets.id, key: "filePath" },
  { table: derivedAssets, id: derivedAssets.id, key: "generatedImagePath" },
  { table: derivedAssets, id: derivedAssets.id, key: "referenceImagePath" },
  { table: storyboards, id: storyboards.id, key: "imagePath" },
  { table: storyboards, id: storyboards.id, key: "audioPath" },
  { table: imageFlows, id: imageFlows.id, key: "resultImagePath" },
  { table: videoTracks, id: videoTracks.id, key: "storyboardImagePath" },
  { table: videoTracks, id: videoTracks.id, key: "lastFrameImagePath" },
  { table: videoCandidates, id: videoCandidates.id, key: "filePath" },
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

function normalizeStringRef(value: unknown): string | null {
  return typeof value === "string" ? normalizeStoredRef(value) : null;
}

function normalizePersistedSkillPath(value: unknown): string | null {
  const normalized = normalizeStringRefForMigration(value);
  if (normalized.quarantined) return "";
  if (normalized.value === null) return null;
  return isAbsolute(normalized.value) ? "" : normalized.value;
}

/** Convert legacy machine-specific absolute file refs to Data Root-relative refs. */
export function migrateStoredFileRefsToDataRoot(db: MarkArtLandDb): MigrationResult {
  let migrated = 0;
  let failed = 0;
  let quarantined = 0;

  for (const field of STORED_REF_FIELDS) {
    const rows = db.select().from(field.table).all() as Record<string, unknown>[];
    const idName = field.id.name;
    for (const row of rows) {
      const value = row[field.key];
      try {
        const normalized = normalizeStringRefForMigration(value);
        if (!normalized.changed) continue;
        db.update(field.table)
          .set({ [field.key]: normalized.value })
          .where(eq(field.id, row[idName] as string))
          .run();
        migrated += 1;
        if (normalized.quarantined) quarantined += 1;
      } catch {
        failed += 1;
      }
    }
  }

  for (const row of db.select().from(imageFlows).all()) {
    const normalized = row.referenceImagePaths.map((value) =>
      normalizeStringRefForMigration(value),
    );
    const next = normalized.flatMap((result) => (result.value ? [result.value] : []));
    if (JSON.stringify(next) === JSON.stringify(row.referenceImagePaths)) continue;
    try {
      db.update(imageFlows)
        .set({ referenceImagePaths: next })
        .where(eq(imageFlows.id, row.id))
        .run();
      migrated += next.filter((value, index) => value !== row.referenceImagePaths[index]).length;
      quarantined += normalized.filter((result) => result.quarantined).length;
    } catch {
      failed += 1;
    }
  }

  for (const row of db.select().from(agentSessions).all()) {
    let changed = 0;
    const chunks = row.chunks.flatMap((chunk) => {
      const normalized = normalizeStringRefForMigration(chunk.path);
      if (normalized.changed) changed += 1;
      if (normalized.quarantined) {
        quarantined += 1;
        return [];
      }
      return [{ ...chunk, path: normalized.value ?? chunk.path }];
    });
    if (changed === 0) continue;
    try {
      db.update(agentSessions).set({ chunks }).where(eq(agentSessions.id, row.id)).run();
      migrated += changed;
    } catch {
      failed += 1;
    }
  }

  for (const row of db.select().from(skillRegistry).all()) {
    const next = normalizePersistedSkillPath(row.path);
    if (next === null || next === row.path) continue;
    try {
      db.update(skillRegistry).set({ path: next }).where(eq(skillRegistry.id, row.id)).run();
      migrated += 1;
    } catch {
      failed += 1;
    }
  }

  return { migrated, failed, quarantined };
}

function normalizeStringRefForMigration(value: unknown): {
  value: string | null;
  changed: boolean;
  quarantined: boolean;
} {
  if (typeof value !== "string") return { value: null, changed: false, quarantined: false };
  try {
    const normalized = normalizeStoredRef(value);
    return { value: normalized, changed: normalized !== value, quarantined: false };
  } catch {
    return { value: null, changed: true, quarantined: true };
  }
}
