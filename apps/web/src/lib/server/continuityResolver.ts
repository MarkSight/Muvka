import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { IntentMaterial, MaterialModality, MaterialSemanticRole } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { resolveEffectiveCharacterBinding } from "./dataObjects/continuityCommands";

type AssetKind = "asset" | "derived_asset";
export type ContinuityReferenceSourceKind = AssetKind | "storyboard_image" | "legacy_path";

export interface ContinuityReferenceFact {
  sourceKind: ContinuityReferenceSourceKind;
  sourceId: string;
  assetId?: string;
  assetKind?: AssetKind;
  revision: number;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  subjectIds: string[];
  required: boolean;
  order: number;
  location: string | null;
  contentHash: string | null;
  verification: "verified" | "hash_unavailable" | "legacy_unverifiable" | "missing";
  label?: string;
}

export type ContinuityResolutionDiagnosticCode =
  | "not_found"
  | "legacy_storyboard_assets"
  | "legacy_track_references"
  | "reference_unavailable"
  | "ambiguous_binding"
  | "unsupported_reference";

export interface ContinuityResolutionDiagnostic {
  code: ContinuityResolutionDiagnosticCode;
  sourceId: string;
  message: string;
}

export interface ContinuityReferenceResolution {
  status: "ready" | "unavailable" | "unverifiable";
  references: ContinuityReferenceFact[];
  diagnostics: ContinuityResolutionDiagnostic[];
}

export type ResolveStoryboardContinuityInput = { projectId: string; storyboardId: string };
export type ResolveVideoTrackContinuityInput = { projectId: string; videoTrackId: string };

type AssetRecord = {
  id: string;
  baseAssetId: string;
  assetKind: AssetKind;
  name: string;
  type: string;
  location: string | null;
  revision: number;
};

type StoryboardRow = Pick<
  typeof storyboards.$inferSelect,
  "id" | "scriptEpisodeId" | "relatedAssetIds" | "imagePath" | "updatedAt"
>;

const ROLE_ORDER: Partial<Record<MaterialSemanticRole, number>> = {
  style: 0,
  scene: 1,
  identity: 2,
  prop: 3,
  first_frame: 4,
  last_frame: 5,
  motion_reference: 6,
  video_reference: 6,
  audio_follow: 7,
  audio_reference: 7,
  voice: 7,
  narration: 7,
  sfx: 7,
};

function resolutionStatus(
  references: readonly ContinuityReferenceFact[],
  diagnostics: readonly ContinuityResolutionDiagnostic[],
): ContinuityReferenceResolution["status"] {
  if (
    references.some(
      (reference) =>
        reference.required && (reference.location === null || reference.contentHash === null),
    ) ||
    diagnostics.some((diagnostic) =>
      ["reference_unavailable", "ambiguous_binding", "not_found"].includes(diagnostic.code),
    )
  ) {
    return "unavailable";
  }
  return diagnostics.some((diagnostic) => diagnostic.code.startsWith("legacy_"))
    ? "unverifiable"
    : "ready";
}

function finish(
  references: ContinuityReferenceFact[],
  diagnostics: ContinuityResolutionDiagnostic[],
): ContinuityReferenceResolution {
  const deduplicated = deduplicateReferences(references);
  deduplicated.sort(
    (left, right) =>
      (ROLE_ORDER[left.semanticRole] ?? 99) - (ROLE_ORDER[right.semanticRole] ?? 99) ||
      left.order - right.order ||
      left.sourceId.localeCompare(right.sourceId),
  );
  deduplicated.forEach((reference, order) => {
    reference.order = order;
  });
  const uniqueDiagnostics = [
    ...new Map(
      diagnostics.map((diagnostic) => [
        `${diagnostic.code}\u0000${diagnostic.sourceId}\u0000${diagnostic.message}`,
        diagnostic,
      ]),
    ).values(),
  ].sort(
    (left, right) =>
      left.sourceId.localeCompare(right.sourceId) || left.code.localeCompare(right.code),
  );
  return {
    status: resolutionStatus(deduplicated, uniqueDiagnostics),
    references: deduplicated,
    diagnostics: uniqueDiagnostics,
  };
}

function contentHashFor(db: MarkArtLandDb, location: string | null): string | null {
  if (!location) return null;
  const hashes = [
    ...new Set(
      db
        .select({ sha256: mediaAssetVersions.sha256 })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, location))
        .all()
        .map((row) => row.sha256),
    ),
  ];
  return hashes.length === 1 ? (hashes[0] ?? null) : null;
}

function assetCatalog(db: MarkArtLandDb, projectId: string): Map<string, AssetRecord> {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const catalog = new Map<string, AssetRecord>();
  for (const row of base) {
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.id,
      assetKind: "asset",
      name: row.name,
      type: row.type,
      location: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath,
      revision: row.updatedAt,
    });
  }
  for (const row of db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    const baseRow = baseById.get(row.baseAssetId);
    catalog.set(row.id, {
      id: row.id,
      baseAssetId: row.baseAssetId,
      assetKind: "derived_asset",
      name: row.name || baseRow?.name || "",
      type: baseRow?.type ?? "",
      location: row.generatedImagePath ?? row.referenceImagePath,
      revision: row.createdAt,
    });
  }
  return catalog;
}

function semanticRoleForAsset(type: string): "identity" | "scene" | "prop" | null {
  if (type === "character") return "identity";
  if (type === "scene") return "scene";
  if (type === "prop") return "prop";
  return null;
}

function assetFact(
  db: MarkArtLandDb,
  record: AssetRecord,
  role: "identity" | "scene" | "prop" | "style",
  order: number,
  verification: ContinuityReferenceFact["verification"] = "verified",
): ContinuityReferenceFact {
  const contentHash = contentHashFor(db, record.location);
  return {
    sourceKind: record.assetKind,
    sourceId: record.id,
    assetId: record.baseAssetId,
    assetKind: record.assetKind,
    revision: record.revision,
    semanticRole: role,
    modality: "image",
    subjectIds: [record.baseAssetId],
    required: true,
    order,
    location: record.location,
    contentHash,
    verification:
      record.location === null
        ? "missing"
        : contentHash === null
          ? verification === "legacy_unverifiable"
            ? verification
            : "hash_unavailable"
          : verification,
    ...(record.name ? { label: record.name } : {}),
  };
}

function missingDiagnostic(sourceId: string, message: string): ContinuityResolutionDiagnostic {
  return { code: "reference_unavailable", sourceId, message };
}

function loadStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  storyboardIds: readonly string[],
): StoryboardRow[] {
  if (storyboardIds.length === 0) return [];
  const byId = new Map(
    db
      .select({
        id: storyboards.id,
        scriptEpisodeId: storyboards.scriptEpisodeId,
        relatedAssetIds: storyboards.relatedAssetIds,
        imagePath: storyboards.imagePath,
        updatedAt: storyboards.updatedAt,
      })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, [...storyboardIds])))
      .all()
      .map((row) => [row.id, row]),
  );
  return storyboardIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

function resolveStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  rows: readonly StoryboardRow[],
): ContinuityReferenceResolution {
  const diagnostics: ContinuityResolutionDiagnostic[] = [];
  const references: ContinuityReferenceFact[] = [];
  const catalog = assetCatalog(db, projectId);
  if (rows.length === 0) {
    return finish(
      [],
      [{ code: "not_found", sourceId: projectId, message: "storyboard not found" }],
    );
  }
  const normalized = db
    .select()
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
  const normalizedByStoryboard = new Map<string, typeof normalized>();
  for (const join of normalized) {
    const list = normalizedByStoryboard.get(join.storyboardId) ?? [];
    list.push(join);
    normalizedByStoryboard.set(join.storyboardId, list);
  }

  let sourceOrder = 0;
  for (const row of rows) {
    const normalizedJoins = normalizedByStoryboard.get(row.id);
    const legacy = normalizedJoins === undefined;
    const joins =
      normalizedJoins ??
      row.relatedAssetIds.map((assetId, order) => ({
        id: `legacy:${row.id}:${assetId}`,
        projectId,
        storyboardId: row.id,
        assetId,
        assetKind: catalog.get(assetId)?.assetKind ?? "asset",
        order,
      }));
    if (legacy) {
      diagnostics.push({
        code: "legacy_storyboard_assets",
        sourceId: row.id,
        message: "storyboard uses relatedAssetIds fallback; normalized roles are unverifiable",
      });
    }

    const seenCharacters = new Set<string>();
    for (const join of joins) {
      const record = catalog.get(join.assetId);
      if (!record) {
        diagnostics.push(missingDiagnostic(join.assetId, "storyboard asset reference is dangling"));
        continue;
      }
      const role = semanticRoleForAsset(record.type);
      if (!role) {
        diagnostics.push({
          code: "unsupported_reference",
          sourceId: record.id,
          message: `asset type ${record.type} is not a visual continuity role`,
        });
        continue;
      }
      if (role !== "identity") {
        references.push(
          assetFact(db, record, role, sourceOrder++, legacy ? "legacy_unverifiable" : "verified"),
        );
        continue;
      }
      if (seenCharacters.has(record.baseAssetId)) continue;
      seenCharacters.add(record.baseAssetId);
      if (!row.scriptEpisodeId) {
        references.push(
          assetFact(
            db,
            catalog.get(record.baseAssetId) ?? record,
            "identity",
            sourceOrder++,
            "legacy_unverifiable",
          ),
        );
        continue;
      }
      const effective = resolveEffectiveCharacterBinding(
        db,
        { projectId, actor: "system", source: "maintenance", operationId: `resolve:${row.id}` },
        {
          scriptEpisodeId: row.scriptEpisodeId,
          characterAssetId: record.baseAssetId,
          storyboardId: row.id,
        },
      );
      if (!effective.ok) {
        diagnostics.push({
          code: effective.code,
          sourceId: record.baseAssetId,
          message: effective.message,
        });
        const effectiveId =
          typeof effective.details?.effectiveAssetId === "string"
            ? effective.details.effectiveAssetId
            : record.baseAssetId;
        const missing = catalog.get(effectiveId) ?? catalog.get(record.baseAssetId);
        if (missing) references.push(assetFact(db, missing, "identity", sourceOrder++));
        continue;
      }
      const selected = catalog.get(effective.value.effectiveAssetId);
      if (!selected) {
        diagnostics.push(
          missingDiagnostic(effective.value.effectiveAssetId, "effective target is missing"),
        );
        continue;
      }
      references.push(
        assetFact(
          db,
          selected,
          "identity",
          sourceOrder++,
          legacy ? "legacy_unverifiable" : "verified",
        ),
      );
    }
  }
  addRequiredDiagnostics(references, diagnostics, "continuity image");
  return finish(references, diagnostics);
}

function addRequiredDiagnostics(
  references: readonly ContinuityReferenceFact[],
  diagnostics: ContinuityResolutionDiagnostic[],
  label: string,
): void {
  for (const reference of references) {
    if (reference.required && reference.location === null) {
      diagnostics.push(missingDiagnostic(reference.sourceId, `required ${label} is missing`));
    } else if (reference.required && reference.contentHash === null) {
      diagnostics.push(
        missingDiagnostic(reference.sourceId, `required ${label} has no immutable hash`),
      );
    }
  }
}

/** Authoritative full-semantic storyboard facts: scene → identity → prop. */
export function resolveStoryboardContinuityReferences(
  db: MarkArtLandDb,
  input: ResolveStoryboardContinuityInput,
): ContinuityReferenceResolution {
  return resolveStoryboardRows(
    db,
    input.projectId,
    loadStoryboardRows(db, input.projectId, [input.storyboardId]),
  );
}

function frameFact(
  db: MarkArtLandDb,
  row: StoryboardRow,
  role: "first_frame" | "last_frame",
  order: number,
  subjectIds: string[],
): ContinuityReferenceFact {
  const contentHash = contentHashFor(db, row.imagePath);
  return {
    sourceKind: "storyboard_image",
    sourceId: row.id,
    revision: row.updatedAt,
    semanticRole: role,
    modality: "image",
    subjectIds: [...new Set(subjectIds)].sort(),
    required: true,
    order,
    location: row.imagePath,
    contentHash,
    verification:
      row.imagePath === null ? "missing" : contentHash ? "verified" : "hash_unavailable",
  };
}

/** Authoritative track facts, combining all member shots and explicit track refs. */
export function resolveVideoTrackContinuityReferences(
  db: MarkArtLandDb,
  input: ResolveVideoTrackContinuityInput,
): ContinuityReferenceResolution {
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, input.projectId), eq(videoTracks.id, input.videoTrackId)))
    .get();
  if (!track) {
    return finish(
      [],
      [{ code: "not_found", sourceId: input.videoTrackId, message: "track not found" }],
    );
  }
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
  const rows = loadStoryboardRows(db, input.projectId, storyboardIds);
  const storyboardResolution =
    rows.length > 0 ? resolveStoryboardRows(db, input.projectId, rows) : finish([], []);
  const references = [...storyboardResolution.references];
  const diagnostics = [...storyboardResolution.diagnostics];
  const catalog = assetCatalog(db, input.projectId);
  const trackRefs = db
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
  let sourceOrder = references.length;
  const subjectsByStoryboard = new Map<string, string[]>();
  for (const row of rows) {
    const shot = resolveStoryboardContinuityReferences(db, {
      projectId: input.projectId,
      storyboardId: row.id,
    });
    subjectsByStoryboard.set(
      row.id,
      [...new Set(shot.references.flatMap((reference) => reference.subjectIds))].sort(),
    );
  }

  if (trackRefs.length > 0) {
    const rowById = new Map(rows.map((row) => [row.id, row]));
    for (const trackRef of trackRefs) {
      if (trackRef.role === "first_frame" || trackRef.role === "last_frame") {
        if (trackRef.sourceKind === "storyboard_image") {
          const row =
            rowById.get(trackRef.sourceId) ??
            loadStoryboardRows(db, input.projectId, [trackRef.sourceId])[0];
          if (row) {
            references.push(
              frameFact(
                db,
                row,
                trackRef.role,
                sourceOrder++,
                subjectsByStoryboard.get(row.id) ?? [],
              ),
            );
          } else {
            diagnostics.push(
              missingDiagnostic(trackRef.sourceId, "track frame storyboard is missing"),
            );
          }
          continue;
        }
        const record = catalog.get(trackRef.sourceId);
        if (!record) {
          diagnostics.push(missingDiagnostic(trackRef.sourceId, "track frame asset is missing"));
          continue;
        }
        const fact = assetFact(
          db,
          record,
          semanticRoleForAsset(record.type) ?? "style",
          sourceOrder++,
        );
        references.push({ ...fact, semanticRole: trackRef.role });
        continue;
      }
      const record = catalog.get(trackRef.sourceId);
      if (!record) {
        diagnostics.push(missingDiagnostic(trackRef.sourceId, "track reference asset is missing"));
        continue;
      }
      const semanticRole =
        trackRef.role === "style_ref"
          ? "style"
          : trackRef.role === "motion_video"
            ? "motion_reference"
            : semanticRoleForAsset(record.type);
      if (!semanticRole || semanticRole === "motion_reference") {
        diagnostics.push({
          code: "unsupported_reference",
          sourceId: trackRef.sourceId,
          message: `track role ${trackRef.role} is not an image continuity reference`,
        });
        continue;
      }
      references.push(assetFact(db, record, semanticRole, sourceOrder++));
    }
  } else {
    diagnostics.push({
      code: "legacy_track_references",
      sourceId: track.id,
      message: "track uses legacy referenceAssetIds/frame paths fallback",
    });
    for (const assetId of track.referenceAssetIds) {
      const record = catalog.get(assetId);
      const role = record ? semanticRoleForAsset(record.type) : null;
      if (record && role)
        references.push(assetFact(db, record, role, sourceOrder++, "legacy_unverifiable"));
      else
        diagnostics.push(
          missingDiagnostic(assetId, "legacy track asset is missing or unsupported"),
        );
    }
    for (const [role, location] of [
      ["first_frame", track.storyboardImagePath],
      ["last_frame", track.lastFrameImagePath],
    ] as const) {
      if (!location) continue;
      references.push({
        sourceKind: "legacy_path",
        sourceId: `${track.id}:${role}`,
        revision: track.updatedAt,
        semanticRole: role,
        modality: "image",
        subjectIds: [],
        required: true,
        order: sourceOrder++,
        location,
        contentHash: contentHashFor(db, location),
        verification: "legacy_unverifiable",
      });
    }
  }
  addRequiredDiagnostics(references, diagnostics, "track reference");
  return finish(references, diagnostics);
}

function deduplicateReferences(
  references: readonly ContinuityReferenceFact[],
): ContinuityReferenceFact[] {
  const result = new Map<string, ContinuityReferenceFact>();
  for (const reference of references) {
    const bodyIdentity =
      reference.contentHash ??
      reference.location ??
      `${reference.sourceKind}:${reference.sourceId}`;
    const key = `${reference.semanticRole}\u0000${bodyIdentity}`;
    const current = result.get(key);
    if (!current) {
      result.set(key, { ...reference, subjectIds: [...new Set(reference.subjectIds)].sort() });
      continue;
    }
    current.subjectIds = [...new Set([...current.subjectIds, ...reference.subjectIds])].sort();
    current.required ||= reference.required;
    current.order = Math.min(current.order, reference.order);
  }
  return [...result.values()];
}

/**
 * Diagnostic for the deprecated `IntentMaterial` transport projection below.
 *
 * `IntentMaterial["role"]` has no scene/prop vocabulary, so those facts are
 * projected onto `identity_ref` — and only there. The canonical resolution above
 * keeps `scene`/`prop`, so this is a boundary adaptation that is reported, never
 * a silent drop and never a permanent coercion.
 */
export interface LegacyIntentProjectionDiagnostic {
  code: "semantic_role_projected";
  sourceId: string;
  semanticRole: MaterialSemanticRole;
  message: string;
}

/** The one legacy role vocabulary, mirrored from `promptInjectionPolicy`. */
function legacyIntentRole(role: MaterialSemanticRole): IntentMaterial["role"] | null {
  if (role === "identity") return "identity_ref";
  if (role === "style") return "style_ref";
  if (role === "first_frame") return "first_frame";
  if (role === "last_frame") return "last_frame";
  if (role === "scene" || role === "prop") return "identity_ref";
  return null;
}

/**
 * Compatibility projection only, at the legacy transport boundary. Scene and
 * prop facts have no legacy role, so they ride the `identity_ref` slot exactly
 * as `promptInjectionPolicy`'s `legacyRole` does — dropping them here silently
 * dropped the storyboard scene and prop references from every legacy caller.
 * The projection is reported through `diagnostics`; the canonical resolution is
 * untouched.
 */
function toLegacyIntent(
  resolution: ContinuityReferenceResolution,
  diagnostics: LegacyIntentProjectionDiagnostic[],
): IntentMaterial[] {
  const material = resolution.references.flatMap((reference): IntentMaterial[] => {
    if (!reference.location) return [];
    const role = legacyIntentRole(reference.semanticRole);
    if (!role) return [];
    if (reference.semanticRole === "scene" || reference.semanticRole === "prop") {
      diagnostics.push({
        code: "semantic_role_projected",
        sourceId: reference.sourceId,
        semanticRole: reference.semanticRole,
        message: `${reference.semanticRole} is projected to identity_ref only at the legacy transport boundary`,
      });
    }
    return [
      {
        role,
        value: reference.location,
        ...(reference.label ? { label: reference.label } : {}),
      },
    ];
  });
  const seen = new Set<string>();
  return material.filter((item) => {
    const key = `${item.role}\u0000${item.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** @deprecated T023 migrates image consumers to full semantic facts. */
export function resolveStoryboardContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveStoryboardContinuityInput,
  diagnostics: LegacyIntentProjectionDiagnostic[] = [],
): IntentMaterial[] {
  return toLegacyIntent(resolveStoryboardContinuityReferences(db, input), diagnostics);
}

/** @deprecated T026 migrates video consumers to full semantic facts. */
export function resolveVideoTrackContinuityMaterial(
  db: MarkArtLandDb,
  input: ResolveVideoTrackContinuityInput,
  diagnostics: LegacyIntentProjectionDiagnostic[] = [],
): IntentMaterial[] {
  return toLegacyIntent(resolveVideoTrackContinuityReferences(db, input), diagnostics);
}
