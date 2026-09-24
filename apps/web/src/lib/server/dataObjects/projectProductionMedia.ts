import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  materializeForProvider,
  mediaAssetMemberships,
  mediaAssetVersions,
  normalizeStoredRef,
} from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import {
  ensureScopeMembership,
  materializeMediaVersion,
  removeScopeMembership,
} from "./mediaVersionCommands";

/**
 * Project production media → creation library (首页素材库 · 项目页签, 2026-09-24).
 *
 * The project tab used to list only media that had been generated in or
 * archived to the project's creation scope, so a project's real production
 * images (character / scene / prop sheets, derived variants) never showed up
 * and an unused project read as empty. This import makes them pickable as
 * references: each current image becomes an owner media version (content
 * hashed, bytes never copied — the version points at the same Data Root ref)
 * with an active membership in the project scope, `sourceKind:
 * "project_asset"`, `sourceId` = the asset row id.
 *
 * Idempotent and incremental: an unchanged image is skipped by dataRef; a
 * regenerated image lands as a new version and the stale membership of that
 * asset is retired, so the tab always mirrors the production state.
 */

export const PROJECT_ASSET_SOURCE_KIND = "project_asset";

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

function imageMediaType(ref: string): string | null {
  const lower = ref.toLowerCase();
  const extension = Object.keys(IMAGE_EXTENSIONS).find((ext) => lower.endsWith(ext));
  return extension ? (IMAGE_EXTENSIONS[extension] ?? null) : null;
}

interface ProductionImage {
  sourceId: string;
  ref: string;
}

function productionImages(db: MarkArtLandDb, projectId: string): ProductionImage[] {
  const images: ProductionImage[] = [];
  for (const row of db
    .select({
      id: assets.id,
      generated: assets.generatedImagePath,
      reference: assets.referenceImagePath,
    })
    .from(assets)
    .where(eq(assets.projectId, projectId))
    .all()) {
    const ref = row.generated ?? row.reference;
    if (ref) images.push({ sourceId: row.id, ref });
  }
  for (const row of db
    .select({
      id: derivedAssets.id,
      generated: derivedAssets.generatedImagePath,
      reference: derivedAssets.referenceImagePath,
    })
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    const ref = row.generated ?? row.reference;
    if (ref) images.push({ sourceId: row.id, ref });
  }
  return images;
}

export function syncProjectProductionMedia(
  db: MarkArtLandDb,
  input: { projectId: string; scopeId: string; ownerUserId: string },
): { imported: number } {
  const images = productionImages(db, input.projectId);
  if (images.length === 0) return { imported: 0 };
  const current = new Map<
    string,
    { membershipId: string; mediaVersionId: string; dataRef: string }[]
  >();
  for (const row of db
    .select({
      membershipId: mediaAssetMemberships.id,
      mediaVersionId: mediaAssetMemberships.mediaVersionId,
      sourceId: mediaAssetMemberships.sourceId,
      dataRef: mediaAssetVersions.dataRef,
    })
    .from(mediaAssetMemberships)
    .innerJoin(mediaAssetVersions, eq(mediaAssetVersions.id, mediaAssetMemberships.mediaVersionId))
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.sourceKind, PROJECT_ASSET_SOURCE_KIND),
        eq(mediaAssetMemberships.state, "active"),
        inArray(
          mediaAssetMemberships.sourceId,
          images.map((image) => image.sourceId),
        ),
      ),
    )
    .all()) {
    const list = current.get(row.sourceId) ?? [];
    list.push({
      membershipId: row.membershipId,
      mediaVersionId: row.mediaVersionId,
      dataRef: row.dataRef,
    });
    current.set(row.sourceId, list);
  }

  let imported = 0;
  for (const image of images) {
    let dataRef: string | null;
    try {
      dataRef = normalizeStoredRef(image.ref);
    } catch {
      continue;
    }
    const mediaType = dataRef ? imageMediaType(dataRef) : null;
    if (!dataRef || !mediaType) continue;
    const existing = current.get(image.sourceId) ?? [];
    if (existing.some((entry) => entry.dataRef === dataRef)) continue;
    let bytes: Buffer;
    try {
      const path = materializeForProvider(dataRef);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    const version = materializeMediaVersion(db, {
      ownerUserId: input.ownerUserId,
      dataRef,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      mediaKind: "image",
      mediaType,
    });
    const membership = ensureScopeMembership(db, {
      scopeId: input.scopeId,
      mediaVersionId: version.id,
      sourceKind: PROJECT_ASSET_SOURCE_KIND,
      sourceId: image.sourceId,
    });
    if (!membership.ok) continue;
    // Retire the asset's previous image through the membership owner command.
    for (const entry of existing) {
      if (entry.membershipId === membership.membershipId) continue;
      removeScopeMembership(db, { scopeId: input.scopeId, mediaVersionId: entry.mediaVersionId });
    }
    imported += 1;
  }
  return { imported };
}
