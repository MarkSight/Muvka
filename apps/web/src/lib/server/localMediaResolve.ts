import { existsSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { materializeForProvider, toDataRef } from "@markartland/db";
import { isProjectMediaRef } from "./mediaPathPolicy";

/*
 * The read-side path gate shared by every route that hands local media to the
 * client. `/api/projects/:projectId/media` inlines the same three checks for a
 * single file; batch download needs them per entry, so they live here rather
 * than being re-typed (and drifting) in a second place.
 */

export interface ResolvedLocalMedia {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Returns the on-disk file a stored media ref points at, or `null` when the
 * caller must not read it. `null` covers every reason equally on purpose - a
 * remote URL, an escape attempt, another project's ref, a deleted file - so
 * the caller cannot accidentally turn "forbidden" into a distinguishable
 * error, and a batch operation can simply skip it.
 */
export function resolveLocalMedia(
  ref: string | null | undefined,
  roots: string[],
  projectId: string,
): ResolvedLocalMedia | null {
  if (!ref) return null;
  if (/^(https?:|data:|blob:)/i.test(ref)) return null;
  let full: string;
  try {
    full = realpathSync(materializeForProvider(ref));
  } catch {
    return null;
  }
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) return null;
  try {
    if (!isProjectMediaRef(toDataRef(full), projectId)) return null;
  } catch {
    return null;
  }
  if (!existsSync(full)) return null;
  const stat = statSync(full);
  if (!stat.isFile() || stat.size === 0) return null;
  return { path: full, size: stat.size, mtimeMs: stat.mtimeMs };
}
