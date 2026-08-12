import { type MarkArtLandDb, assets, derivedAssets } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { isMissingLocalFile } from "./storage";

/**
 * Self-healing for deleted media. If a generated asset's local file is gone
 * (storage cleared, manual delete), reset it to "Not Generated" (idle, no path)
 * so the user can regenerate. Remote refs are left untouched — we can't cheaply
 * verify them, and they aren't ours to manage.
 */
export function reconcileProjectAssets(db: MarkArtLandDb, projectId: string): void {
  for (const a of db.select().from(assets).where(eq(assets.projectId, projectId)).all()) {
    if (isMissingLocalFile(a.generatedImagePath)) {
      db.update(assets)
        .set({
          generatedImagePath: null,
          generationState: "idle",
          errorReason: null,
          updatedAt: now(),
        })
        .where(and(eq(assets.projectId, projectId), eq(assets.id, a.id)))
        .run();
    }
    if (isMissingLocalFile(a.filePath)) {
      db.update(assets)
        .set({ filePath: null, generationState: "idle", updatedAt: now() })
        .where(and(eq(assets.projectId, projectId), eq(assets.id, a.id)))
        .run();
    }
  }
  for (const d of db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    if (isMissingLocalFile(d.generatedImagePath)) {
      db.update(derivedAssets)
        .set({ generatedImagePath: null, generationState: "idle", errorReason: null })
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, d.id)))
        .run();
    }
  }
}

/** Reconcile every project's assets (used after a bulk storage clear). */
export function reconcileAllAssets(db: MarkArtLandDb): void {
  const projectIds = new Set(
    db
      .select({ id: assets.projectId })
      .from(assets)
      .all()
      .map((r) => r.id),
  );
  for (const id of projectIds) reconcileProjectAssets(db, id);
}
