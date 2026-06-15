import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import { type MarkArtLandDb, defaultDataDir, settings } from "@markartland/db";
import { newId } from "@markartland/shared";
import { eq } from "drizzle-orm";

/**
 * Local object storage for generated media. Everything ComfyUI (or a remote
 * API) produces is downloaded here so the app never depends on the remote
 * server staying up. One root, split by content type / stage:
 *   <root>/images       generated stills (assets, storyboards, derived)
 *   <root>/videos       generated clips
 *   <root>/audio        generated / bound audio
 *   <root>/intermediate preserved intermediate stage outputs
 *   <root>/final        final edited / exported results
 * Root defaults to <dataDir>/storage and is user-configurable in Settings.
 */

export const STORAGE_CATEGORIES = ["images", "videos", "audio", "intermediate", "final"] as const;
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];

const STORAGE_ROOT_KEY = "storage_root";

export function defaultStorageRoot(): string {
  return join(defaultDataDir(), "storage");
}

export function storageRoot(db: MarkArtLandDb): string {
  const row = db.select().from(settings).where(eq(settings.key, STORAGE_ROOT_KEY)).get();
  return row?.value?.trim() || defaultStorageRoot();
}

export function setStorageRoot(db: MarkArtLandDb, root: string): string {
  const value = root.trim() || defaultStorageRoot();
  db.insert(settings)
    .values({ key: STORAGE_ROOT_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
  return value;
}

function categoryDir(db: MarkArtLandDb, category: StorageCategory): string {
  const dir = join(storageRoot(db), category);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
};

function extFromUrl(url: string): string | undefined {
  try {
    const match = /filename=([^&]+)/.exec(url);
    const name = match?.[1] ? decodeURIComponent(match[1]) : new URL(url).pathname;
    return extname(name) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Download a remote/data URL into local storage and return the absolute local
 * path. Already-local paths are returned untouched (idempotent for re-runs).
 */
export async function storeRemoteAsset(
  db: MarkArtLandDb,
  url: string,
  category: StorageCategory,
  signal?: AbortSignal,
): Promise<string> {
  if (!/^https?:|^data:/i.test(url)) return url;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Could not download generated asset (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const ext = EXT_BY_TYPE[contentType] ?? extFromUrl(url) ?? ".bin";
  const file = join(categoryDir(db, category), `${newId("obj")}${ext}`);
  writeFileSync(file, buf);
  return file;
}

export interface CategoryStat {
  category: StorageCategory;
  files: number;
  bytes: number;
}

function statDir(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const sub = statDir(join(dir, entry.name));
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(join(dir, entry.name)).size;
    }
  }
  return { files, bytes };
}

export function storageStats(db: MarkArtLandDb): { root: string; categories: CategoryStat[] } {
  const root = storageRoot(db);
  return {
    root,
    categories: STORAGE_CATEGORIES.map((category) => ({
      category,
      ...statDir(join(root, category)),
    })),
  };
}

/** Delete every file inside one category directory (the directory itself stays). */
export function clearCategory(db: MarkArtLandDb, category: StorageCategory): void {
  const dir = join(storageRoot(db), category);
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/** Realpath'd roots the media route is allowed to serve from (data dir + storage root). */
export function allowedMediaRoots(db: MarkArtLandDb): string[] {
  const roots = new Set<string>();
  for (const r of [defaultDataDir(), storageRoot(db)]) {
    try {
      roots.add(realpathSync(resolve(r)));
    } catch {
      // not created yet — ignore
    }
  }
  return [...roots];
}

/** A stored reference is a missing local object when it's a local path that no longer exists. */
export function isMissingLocalFile(path: string | null | undefined): boolean {
  if (!path) return false;
  if (/^(https?:|data:|blob:)/i.test(path)) return false; // remote refs aren't ours to track
  return !existsSync(path);
}
