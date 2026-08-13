import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { type IntentMaterial, SlotRole } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";

type AssetKind = "asset" | "derived_asset";

type StoryboardReference = {
  storyboardId: string;
  assetId: string;
  assetKind: AssetKind;
  order: number;
};

type AssetImage = {
  id: string;
  baseAssetId: string;
  name: string;
  type: string;
  value: string | null;
};

export type ResolveStoryboardContinuityInput = {
  projectId: string;
  storyboardId: string;
};

export type ResolveVideoTrackContinuityInput = {
  projectId: string;
  videoTrackId: string;
};

/**
 * Resolve the role-tagged continuity material for one shot. This is a pure
 * read model: normalized relations are first-hit, legacy JSON is fallback,
 * and no cache or persisted projection is updated while reading.
 */
export function resolveStoryboardContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveStoryboardContinuityInput,
): IntentMaterial[] {
  return resolveStoryboardBatch(db, input.projectId, [input.storyboardId]);
}

/**
 * Resolve all material needed by one video track. Track reference roles are
 * preserved, while character identity material is resolved only from the
 * storyboards that actually belong to the track.
 */
export function resolveVideoTrackContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveVideoTrackContinuityInput,
): IntentMaterial[] {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, input.projectId), eq(videoTracks.id, input.videoTrackId)))
    .get();
  if (!track) return [];

  const memberships = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, input.projectId),
        eq(videoTrackStoryboards.videoTrackId, input.videoTrackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order))
    .all();
  const storyboardIds =
    memberships.length > 0
      ? memberships.map((membership) => membership.storyboardId)
      : track.storyboardId
        ? [track.storyboardId]
        : [];

  const characterMaterial = resolveStoryboardBatch(db, input.projectId, storyboardIds);
  const references = db
    .select()
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, input.projectId),
        eq(videoTrackReferences.videoTrackId, input.videoTrackId),
      ),
    )
    .orderBy(asc(videoTrackReferences.order))
    .all();

  const trackMaterial =
    references.length > 0
      ? resolveTrackReferences(db, input.projectId, references)
      : resolveLegacyTrackMaterial(db, input.projectId, track);
  return deduplicateMaterial([...characterMaterial, ...trackMaterial]);
}

function resolveStoryboardBatch(
  db: MarkArtLandDb,
  projectId: string,
  storyboardIds: string[],
): IntentMaterial[] {
  if (storyboardIds.length === 0) return [];
  const rows = db
    .select({
      id: storyboards.id,
      scriptEpisodeId: storyboards.scriptEpisodeId,
      relatedAssetIds: storyboards.relatedAssetIds,
    })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, storyboardIds)))
    .all();
  if (rows.length === 0) return [];

  const normalized = db
    .select({
      storyboardId: storyboardAssets.storyboardId,
      assetId: storyboardAssets.assetId,
      assetKind: storyboardAssets.assetKind,
      order: storyboardAssets.order,
    })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        inArray(
          storyboardAssets.storyboardId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all();
  const normalizedByStoryboard = new Map<string, StoryboardReference[]>();
  for (const reference of normalized) {
    const refs = normalizedByStoryboard.get(reference.storyboardId) ?? [];
    normalizedByStoryboard.set(reference.storyboardId, refs);
    if (reference.assetKind !== "asset" && reference.assetKind !== "derived_asset") continue;
    refs.push({ ...reference, assetKind: reference.assetKind });
  }

  const referencedIds = new Set(normalized.map((reference) => reference.assetId));
  for (const row of rows) {
    if (normalizedByStoryboard.has(row.id)) continue;
    for (const assetId of row.relatedAssetIds) referencedIds.add(assetId);
  }
  const imageCatalog = loadImageCatalog(db, projectId, [...referencedIds]);

  const referencesByStoryboard = new Map<string, StoryboardReference[]>();
  for (const row of rows) {
    const current = normalizedByStoryboard.get(row.id);
    if (current) {
      referencesByStoryboard.set(row.id, current);
      continue;
    }
    referencesByStoryboard.set(
      row.id,
      row.relatedAssetIds.flatMap((assetId, order) => {
        const image = imageCatalog.get(assetId);
        return image
          ? [
              {
                storyboardId: row.id,
                assetId,
                assetKind: image.id === image.baseAssetId ? "asset" : "derived_asset",
                order,
              },
            ]
          : [];
      }),
    );
  }

  const episodeIds = [
    ...new Set(rows.flatMap((row) => (row.scriptEpisodeId ? [row.scriptEpisodeId] : []))),
  ];
  const bindings =
    episodeIds.length === 0
      ? []
      : db
          .select()
          .from(episodeCharacterBindings)
          .where(
            and(
              eq(episodeCharacterBindings.projectId, projectId),
              inArray(episodeCharacterBindings.scriptEpisodeId, episodeIds),
            ),
          )
          .all();
  const bindingIds = bindings.map((binding) => binding.boundAssetId);
  const completeCatalog = loadImageCatalog(db, projectId, [
    ...new Set([...referencedIds, ...bindingIds]),
  ]);
  const bindingByEpisodeCharacter = new Map(
    bindings.map((binding) => [
      `${binding.scriptEpisodeId}:${binding.characterAssetId}`,
      binding.boundAssetId,
    ]),
  );
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const material: IntentMaterial[] = [];
  for (const storyboardId of storyboardIds) {
    const row = rowById.get(storyboardId);
    if (!row) continue;
    const references = referencesByStoryboard.get(storyboardId) ?? [];
    const characterOrder: string[] = [];
    const explicitDerivedByCharacter = new Map<string, string>();
    for (const reference of references) {
      const image = completeCatalog.get(reference.assetId);
      if (!image || image.type !== "character") continue;
      if (!characterOrder.includes(image.baseAssetId)) characterOrder.push(image.baseAssetId);
      if (
        reference.assetKind === "derived_asset" &&
        !explicitDerivedByCharacter.has(image.baseAssetId)
      ) {
        explicitDerivedByCharacter.set(image.baseAssetId, image.id);
      }
    }
    for (const characterId of characterOrder) {
      const selectedId =
        explicitDerivedByCharacter.get(characterId) ??
        (row.scriptEpisodeId
          ? bindingByEpisodeCharacter.get(`${row.scriptEpisodeId}:${characterId}`)
          : undefined) ??
        characterId;
      const selected = completeCatalog.get(selectedId);
      if (!selected?.value) continue;
      material.push({ role: "identity_ref", value: selected.value, label: selected.name });
    }
  }
  return deduplicateMaterial(material);
}

function loadImageCatalog(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
): Map<string, AssetImage> {
  if (ids.length === 0) return new Map();
  const uniqueIds = [...new Set(ids)];
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), inArray(assets.id, uniqueIds)))
    .all();
  const derived = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, uniqueIds)))
    .all();
  const baseIds = [...new Set(derived.map((row) => row.baseAssetId))];
  const missingBaseIds = baseIds.filter((id) => !base.some((row) => row.id === id));
  const derivedBases =
    missingBaseIds.length === 0
      ? []
      : db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, missingBaseIds)))
          .all();
  const allBase = [...base, ...derivedBases];
  const baseById = new Map(allBase.map((row) => [row.id, row]));
  const catalog = new Map<string, AssetImage>();
  for (const row of allBase) {
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.id,
      name: row.name,
      type: row.type,
      value: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath,
    });
  }
  for (const row of derived) {
    const baseRow = baseById.get(row.baseAssetId);
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.baseAssetId,
      name: row.name || baseRow?.name || "",
      type: baseRow?.type ?? "",
      value: row.generatedImagePath ?? row.referenceImagePath,
    });
  }
  return catalog;
}

function resolveTrackReferences(
  db: MarkArtLandDb,
  projectId: string,
  references: (typeof videoTrackReferences.$inferSelect)[],
): IntentMaterial[] {
  const catalog = loadImageCatalog(
    db,
    projectId,
    references
      .filter(
        (reference) => reference.sourceKind === "asset" || reference.sourceKind === "derived_asset",
      )
      .map((reference) => reference.sourceId),
  );
  const storyboardIds = references
    .filter((reference) => reference.sourceKind === "storyboard_image")
    .map((reference) => reference.sourceId);
  const storyboardImages =
    storyboardIds.length === 0
      ? new Map<string, string>()
      : new Map(
          db
            .select({ id: storyboards.id, imagePath: storyboards.imagePath })
            .from(storyboards)
            .where(
              and(eq(storyboards.projectId, projectId), inArray(storyboards.id, storyboardIds)),
            )
            .all()
            .flatMap((row) => (row.imagePath ? [[row.id, row.imagePath] as const] : [])),
        );
  return references.flatMap((reference) => {
    const role = normalizeReferenceRole(reference.role);
    if (!role) return [];
    const image = catalog.get(reference.sourceId);
    const value =
      reference.sourceKind === "storyboard_image"
        ? storyboardImages.get(reference.sourceId)
        : image?.value;
    return value ? [{ role, value, ...(image?.name ? { label: image.name } : {}) }] : [];
  });
}

function resolveLegacyTrackMaterial(
  db: MarkArtLandDb,
  projectId: string,
  track: typeof videoTracks.$inferSelect,
): IntentMaterial[] {
  const catalog = loadImageCatalog(db, projectId, track.referenceAssetIds);
  const material: IntentMaterial[] = track.referenceAssetIds.flatMap((id) => {
    const image = catalog.get(id);
    return image?.value
      ? [{ role: "identity_ref", value: image.value, ...(image.name ? { label: image.name } : {}) }]
      : [];
  });
  if (track.storyboardImagePath) {
    material.push({ role: "first_frame", value: track.storyboardImagePath });
  }
  if (track.lastFrameImagePath) {
    material.push({ role: "last_frame", value: track.lastFrameImagePath });
  }
  return material;
}

function normalizeReferenceRole(role: string): IntentMaterial["role"] | null {
  if (role === "reference_image") return "identity_ref";
  const parsed = SlotRole.safeParse(role);
  return parsed.success ? parsed.data : null;
}

function deduplicateMaterial(material: IntentMaterial[]): IntentMaterial[] {
  const seen = new Set<string>();
  return material.filter((item) => {
    const key = `${item.role}\u0000${item.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
