import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaCandidates,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import {
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  type ProductionResult,
  canonicalJsonStringify,
  productionError,
  productionOk,
  validateMaterialManifest,
} from "@markartland/shared";
import { and, asc, eq } from "drizzle-orm";
import type { AssetGenerationPlan } from "./assetGenerationPolicy";
import {
  type ContinuityReferenceFact,
  type ContinuityResolutionDiagnostic,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { resolveTrustedLocalFile } from "./localRefPolicy";

export type ContinuityMaterialTarget =
  | { kind: "asset" | "derived_asset"; id: string; generationPlan: AssetGenerationPlan }
  | { kind: "storyboard"; id: string }
  | { kind: "video_track"; id: string };

export interface CompileContinuityMaterialInput {
  projectId: string;
  target: ContinuityMaterialTarget;
}

export interface CompiledContinuityMaterials {
  slice: PlanSlice;
  manifest: MaterialManifest;
  /** Runtime-only transport locations, keyed by materialId. Never canonical identity. */
  locations: Record<string, string>;
  diagnostics: ContinuityResolutionDiagnostic[];
}

function stableId(prefix: string, value: unknown): string {
  return `${prefix}_${createHash("sha256")
    .update(canonicalJsonStringify(value), "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

function materialIdFor(reference: ContinuityReferenceFact): string {
  return stableId("mat", {
    sourceKind: reference.sourceKind,
    sourceId: reference.sourceId,
    revision: reference.revision,
    contentHash: reference.contentHash,
    semanticRole: reference.semanticRole,
  });
}

function runtimeLocation(location: string): ProductionResult<string> {
  if (/^https?:\/\//i.test(location)) return productionOk(location);
  try {
    return productionOk(resolveTrustedLocalFile(location));
  } catch (error) {
    return productionError("reference_unavailable", "continuity media is not a trusted file", {
      recoverable: false,
      details: {
        reason: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

function compileReferences(
  references: readonly ContinuityReferenceFact[],
): ProductionResult<{ materials: MaterialRef[]; locations: Record<string, string> }> {
  const materials: MaterialRef[] = [];
  const locations: Record<string, string> = {};
  for (const [order, reference] of references.entries()) {
    if (reference.required && (!reference.contentHash || !reference.location)) {
      return productionError(
        "reference_unavailable",
        "required continuity reference is unavailable",
        {
          recoverable: false,
          details: { sourceKind: reference.sourceKind, sourceId: reference.sourceId },
        },
      );
    }
    const materialId = materialIdFor(reference);
    const material: MaterialRef = {
      materialId,
      ...(reference.sourceKind === "asset" || reference.sourceKind === "derived_asset"
        ? { assetId: reference.sourceId }
        : reference.assetId
          ? { assetId: reference.assetId }
          : {}),
      ...(reference.revision > 0 ? { revision: reference.revision } : {}),
      ...(reference.contentHash ? { contentHash: reference.contentHash } : {}),
      modality: reference.modality,
      semanticRole: reference.semanticRole,
      subjectIds: reference.subjectIds,
      required: reference.required,
      order,
    };
    if (reference.location) {
      const resolved = runtimeLocation(reference.location);
      if (!resolved.ok) return resolved;
      locations[materialId] = resolved.value;
    }
    materials.push(material);
  }
  return productionOk({ materials, locations });
}

function validateCompiled(
  slice: PlanSlice,
  materials: MaterialRef[],
  locations: Record<string, string>,
  diagnostics: ContinuityResolutionDiagnostic[],
): ProductionResult<CompiledContinuityMaterials> {
  const manifestResult = validateMaterialManifest({
    manifestId: stableId(
      "manifest",
      materials.map(({ materialId, contentHash, semanticRole, subjectIds, required, order }) => ({
        materialId,
        contentHash,
        semanticRole,
        subjectIds,
        required,
        order,
      })),
    ),
    materials,
  });
  if (!manifestResult.ok) return manifestResult;
  return productionOk({ slice, manifest: manifestResult.value, locations, diagnostics });
}

function assetTargetLocation(
  db: MarkArtLandDb,
  projectId: string,
  target: Extract<ContinuityMaterialTarget, { kind: "asset" | "derived_asset" }>,
  candidateId: string | undefined,
): string | null {
  if (candidateId) {
    const candidate = db
      .select({ filePath: mediaCandidates.filePath })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.id, candidateId),
          eq(mediaCandidates.targetKind, target.kind),
          eq(mediaCandidates.targetId, target.id),
        ),
      )
      .get();
    if (candidate?.filePath) return candidate.filePath;
  }
  if (target.kind === "asset") {
    const row = db
      .select({
        generatedImagePath: assets.generatedImagePath,
        referenceImagePath: assets.referenceImagePath,
        filePath: assets.filePath,
      })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, target.id)))
      .get();
    return row?.generatedImagePath ?? row?.referenceImagePath ?? row?.filePath ?? null;
  }
  const row = db
    .select({
      generatedImagePath: derivedAssets.generatedImagePath,
      referenceImagePath: derivedAssets.referenceImagePath,
    })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, target.id)))
    .get();
  return row?.generatedImagePath ?? row?.referenceImagePath ?? null;
}

function compileAssetTarget(
  db: MarkArtLandDb,
  input: CompileContinuityMaterialInput,
  target: Extract<ContinuityMaterialTarget, { kind: "asset" | "derived_asset" }>,
): ProductionResult<CompiledContinuityMaterials> {
  const materials: MaterialRef[] = [];
  const locations: Record<string, string> = {};
  for (const [order, source] of target.generationPlan.manifest.materials.entries()) {
    const materialId = stableId("mat", {
      sourceKind: target.kind,
      sourceId: target.id,
      revision: source.revision ?? 0,
      contentHash: source.contentHash ?? null,
      semanticRole: source.semanticRole,
    });
    const material: MaterialRef = { ...source, materialId, order };
    if (source.modality !== "text") {
      const location = assetTargetLocation(db, input.projectId, target, source.candidateId);
      if (!location) {
        return productionError("reference_unavailable", "asset continuity image is unavailable", {
          recoverable: false,
          details: { targetKind: target.kind, targetId: target.id },
        });
      }
      const resolved = runtimeLocation(location);
      if (!resolved.ok) return resolved;
      locations[materialId] = resolved.value;
    }
    materials.push(material);
  }
  return validateCompiled(
    {
      goal: `Generate ${target.kind.replace("_", " ")} ${target.id}`,
      shotIds: [],
      groupIds: [],
      anchorIds: [target.id],
      factIds: [],
      contextNotes: `generationMode=${target.generationPlan.mode}`,
    },
    materials,
    locations,
    [],
  );
}

function storyboardSlice(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): PlanSlice | null {
  const row = db
    .select({ visualPrompt: storyboards.visualPrompt, videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!row) return null;
  const visual = typeof row.videoDesc?.visual === "string" ? row.videoDesc.visual : "";
  return {
    goal: row.visualPrompt || visual || `Generate storyboard ${storyboardId}`,
    shotIds: [storyboardId],
    groupIds: [],
    anchorIds: [],
    factIds: [],
    contextNotes: "",
  };
}

function trackSlice(db: MarkArtLandDb, projectId: string, trackId: string): PlanSlice | null {
  const track = db
    .select({ prompt: videoTracks.prompt })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) return null;
  const shotIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, trackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order))
    .all()
    .map((row) => row.storyboardId);
  return {
    goal: track.prompt || `Generate video track ${trackId}`,
    shotIds,
    groupIds: [trackId],
    anchorIds: [],
    factIds: [],
    contextNotes: "",
  };
}

/** Compile DB continuity facts into canonical identity plus runtime-only locations. */
export function compileContinuityMaterials(
  db: MarkArtLandDb,
  input: CompileContinuityMaterialInput,
): ProductionResult<CompiledContinuityMaterials> {
  const { target } = input;
  if (target.kind === "asset" || target.kind === "derived_asset") {
    return compileAssetTarget(db, input, target);
  }
  const resolution =
    target.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, {
          projectId: input.projectId,
          storyboardId: target.id,
        })
      : resolveVideoTrackContinuityReferences(db, {
          projectId: input.projectId,
          videoTrackId: target.id,
        });
  if (resolution.status === "unavailable") {
    return productionError("reference_unavailable", "continuity references are unavailable", {
      recoverable: false,
      details: { diagnostics: resolution.diagnostics },
    });
  }
  const compiled = compileReferences(resolution.references);
  if (!compiled.ok) return compiled;
  const slice =
    target.kind === "storyboard"
      ? storyboardSlice(db, input.projectId, target.id)
      : trackSlice(db, input.projectId, target.id);
  if (!slice) {
    return productionError("invalid_input", `${target.kind} not found`, {
      recoverable: false,
      details: { targetId: target.id },
    });
  }
  slice.anchorIds = [
    ...new Set(resolution.references.flatMap((reference) => reference.subjectIds)),
  ];
  return validateCompiled(
    slice,
    compiled.value.materials,
    compiled.value.locations,
    resolution.diagnostics,
  );
}
