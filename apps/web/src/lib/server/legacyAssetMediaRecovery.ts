import { existsSync } from "node:fs";
import {
  type MarkArtLandDb,
  agentSessions,
  assets,
  dataPath,
  normalizeStoredRef,
} from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";

interface LegacyAssetSnapshot {
  id: string;
  projectId: string;
  generatedImagePath: string;
}

/**
 * Restores an asset image only when the durable Agent transcript contains an
 * exact historical asset-id/project-id/path tuple and that path still exists
 * under the active Data Root. This is deliberately not filename matching:
 * absent evidence remains absent instead of attaching another asset's image.
 */
export function recoverLegacyAssetMediaFromSessionSnapshots(db: MarkArtLandDb): number {
  const snapshots = new Map<string, LegacyAssetSnapshot>();
  for (const session of db.select({ messages: agentSessions.messages }).from(agentSessions).all()) {
    collectSnapshots(session.messages, snapshots);
  }

  let recovered = 0;
  for (const snapshot of snapshots.values()) {
    const asset = db
      .select()
      .from(assets)
      .where(and(eq(assets.id, snapshot.id), eq(assets.projectId, snapshot.projectId)))
      .get();
    if (!asset || asset.generatedImagePath) continue;

    const path = normalizeSnapshotPath(snapshot.generatedImagePath);
    if (!path || !existsSync(dataPath(...path.split("/")))) continue;

    db.update(assets)
      .set({
        generatedImagePath: path,
        generationState: "succeeded",
        errorReason: null,
        updatedAt: now(),
      })
      .where(and(eq(assets.id, asset.id), eq(assets.projectId, asset.projectId)))
      .run();
    recovered += 1;
  }
  return recovered;
}

function collectSnapshots(value: unknown, snapshots: Map<string, LegacyAssetSnapshot>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSnapshots(item, snapshots);
    return;
  }
  if (!value || typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  if (
    typeof record.id === "string" &&
    record.id.startsWith("ast_") &&
    typeof record.projectId === "string" &&
    typeof record.generatedImagePath === "string" &&
    record.generationState === "succeeded"
  ) {
    snapshots.set(record.id, {
      id: record.id,
      projectId: record.projectId,
      generatedImagePath: record.generatedImagePath,
    });
  }
  for (const item of Object.values(record)) {
    if (typeof item !== "string") {
      collectSnapshots(item, snapshots);
      continue;
    }
    try {
      collectSnapshots(JSON.parse(item), snapshots);
    } catch {
      // Normal conversation text is not a structured state snapshot.
    }
  }
}

function normalizeSnapshotPath(value: string): string | null {
  try {
    const normalized = normalizeStoredRef(value);
    return normalized?.startsWith("storage/images/") ? normalized : null;
  } catch {
    return null;
  }
}
