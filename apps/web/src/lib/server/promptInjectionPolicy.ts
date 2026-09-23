import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  storyboards,
} from "@markartland/db";
import {
  type AssetMentionCatalogItem,
  type GenerationIntent,
  GenerationIntentSchema,
  type IntentMaterial,
  type MaterialRef,
  type StoryboardAssetRef,
  assetSheetAspectForType,
  compileStoryboardImagePrompt,
  normalizeResolution,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type AgentRecallContext,
  type BuildAgentRecallContextInput,
  buildAgentRecallContext,
} from "./agentRecallContext";
import { type AssetGenerationPlan, planAssetGeneration } from "./assetGenerationPolicy";
import { compileAssetImagePrompt, isArtManualAssetType, promptLooksPolished } from "./assetPrompt";
import {
  type CompiledContinuityMaterials,
  compileContinuityMaterials,
} from "./continuityMaterialCompiler";
import { resolveStoryboardContinuityMaterial } from "./continuityResolver";
import {
  type DomainResult,
  type OperationContext,
  createOperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { buildProjectTurnContext } from "./projectContext";
import { artStyleAnchors, projectVideoRatio } from "./styleManual";

export type GenerationTargetKind = "asset" | "derived_asset" | "storyboard" | "image_flow";

export type ProjectSurfaceContext = {
  stage: string;
  route?: string;
  activeTab?: string;
  scriptEpisodeId?: string;
};

export type GenerationEnvelope = {
  positiveStyle: string | null;
  negativeStyle: string | null;
  aspect: string | null;
  resolution: string | null;
  injectPositiveStyle: boolean;
};

export interface ProjectAgentTurnRecallInput
  extends Omit<BuildAgentRecallContextInput, "projectId"> {
  operation: Omit<OperationContext, "projectId">;
}

export interface ProjectAgentTurnContextResult {
  text: string;
  recall: AgentRecallContext;
}

/** Keeps the legacy string contract byte-for-byte when recall is not requested. */
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface?: ProjectSurfaceContext,
): string;
/** Detailed overload injects recall text and exposes its deterministic budget metadata. */
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface: ProjectSurfaceContext | undefined,
  recall: ProjectAgentTurnRecallInput,
): DomainResult<ProjectAgentTurnContextResult>;
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface?: ProjectSurfaceContext,
  recall?: ProjectAgentTurnRecallInput,
): string | DomainResult<ProjectAgentTurnContextResult> {
  const projectContext = buildProjectTurnContext(db, projectId);
  if (!surface && !recall) return projectContext;
  let baseContext = projectContext;
  if (surface) {
    const lines = [
      "",
      "[SYSTEM SURFACE CONTEXT]",
      `- stage: ${surface.stage}`,
      surface.route ? `- route: ${surface.route}` : null,
      surface.activeTab ? `- active tab: ${surface.activeTab}` : null,
      surface.scriptEpisodeId ? `- selected scriptEpisodeId: ${surface.scriptEpisodeId}` : null,
    ].filter((line): line is string => typeof line === "string");
    baseContext = `${projectContext}\n${lines.join("\n")}`;
  }
  if (!recall) return baseContext;

  let operation: OperationContext;
  try {
    operation = createOperationContext({ ...recall.operation, projectId });
  } catch (error) {
    return domainFailure(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid recall operation context",
    );
  }
  const recallContext = buildAgentRecallContext(db, operation, {
    projectId,
    sessionId: recall.sessionId,
    ...(recall.episodeId === undefined ? {} : { episodeId: recall.episodeId }),
    ...(recall.tokenBudget === undefined ? {} : { tokenBudget: recall.tokenBudget }),
    ...(recall.archive === undefined ? {} : { archive: recall.archive }),
  });
  if (!recallContext.ok) return recallContext;
  return domainSuccess({
    text: recallContext.value.text ? `${baseContext}\n\n${recallContext.value.text}` : baseContext,
    recall: recallContext.value,
  });
}

export function buildGenerationEnvelope(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: GenerationTargetKind | "video",
  target?: { aspect?: string | null; resolution?: string | null },
): GenerationEnvelope {
  const anchors = artStyleAnchors(db, projectId);
  return {
    positiveStyle: anchors.positive,
    negativeStyle: anchors.negative,
    aspect:
      target?.aspect ??
      (targetKind === "asset" || targetKind === "derived_asset"
        ? null
        : projectVideoRatio(db, projectId)),
    resolution: normalizeResolution(target?.resolution ?? projectImageQuality(db, projectId)),
    // Unified owner: the mode-B quality-lock anchor is the one deterministic
    // backstop against style drift and must reach every image-bearing target,
    // not just storyboard/image_flow. Character/prop/scene base assets define
    // the identity later referenced (via identity_ref material) by every
    // derived asset and storyboard, so excluding them left cross-character
    // consistency resting entirely on one free-text LLM call with no anchor.
    injectPositiveStyle: targetKind !== "video",
  };
}

export interface ImageMaterialProjectionDiagnostic {
  code:
    | "legacy_projection"
    | "semantic_role_projected"
    | "text_material_not_transportable"
    | "continuity_compilation_unavailable";
  materialId?: string;
  semanticRole?: string;
  message: string;
}

export interface CompiledImageGenerationIntent {
  intent: GenerationIntent;
  continuity: CompiledContinuityMaterials | null;
  projectionDiagnostics: ImageMaterialProjectionDiagnostic[];
}

export interface CompileImageGenerationInput {
  projectId: string;
  targetKind: GenerationTargetKind;
  targetId: string;
  instruction?: string;
  /** Admission result frozen into the task payload by the asset route. */
  generationPlan?: AssetGenerationPlan;
  /** Workers set this before billing/submission; legacy UI callers may still project old rows. */
  strictContinuity?: boolean;
}

function contentHashForLocation(db: MarkArtLandDb, location: string | null): string | null {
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

function selectedCandidate(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: "asset" | "derived_asset",
  targetId: string,
): { candidateId: string | null; contentHash: string | null } | null {
  const candidates = db
    .select({ id: mediaCandidates.id, filePath: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, targetKind),
        eq(mediaCandidates.targetId, targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .all();
  if (candidates.length !== 1) return null;
  const candidate = candidates[0];
  if (!candidate) return null;
  return {
    candidateId: candidate.id,
    contentHash: contentHashForLocation(db, candidate.filePath),
  };
}

function inferredAssetGenerationPlan(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): AssetGenerationPlan | null {
  if (input.generationPlan) return input.generationPlan;
  if (input.targetKind !== "asset" && input.targetKind !== "derived_asset") return null;
  if (input.targetKind === "asset") {
    const row = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, input.projectId), eq(assets.id, input.targetId)))
      .get();
    if (!row || !["character", "scene", "prop"].includes(row.type)) return null;
    const current = row.generatedImagePath ?? row.referenceImagePath ?? row.filePath;
    const canonical =
      selectedCandidate(db, input.projectId, "asset", row.id) ??
      (current ? { candidateId: null, contentHash: contentHashForLocation(db, current) } : null);
    const planned = planAssetGeneration({
      asset: {
        id: row.id,
        type: row.type as "character" | "scene" | "prop",
        structured: row.structured,
      },
      canonicalImage: canonical,
    });
    return planned.ok ? planned.value : null;
  }
  const row = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, input.projectId), eq(derivedAssets.id, input.targetId)))
    .get();
  if (!row) return null;
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, input.projectId), eq(assets.id, row.baseAssetId)))
    .get();
  if (!base || !["character", "scene", "prop"].includes(base.type)) return null;
  const current = row.generatedImagePath ?? row.referenceImagePath;
  const canonical =
    selectedCandidate(db, input.projectId, "derived_asset", row.id) ??
    (current ? { candidateId: null, contentHash: contentHashForLocation(db, current) } : null);
  const planned = planAssetGeneration({
    asset: {
      id: row.id,
      type: base.type as "character" | "scene" | "prop",
      structured: base.structured,
    },
    canonicalImage: canonical,
  });
  return planned.ok ? planned.value : null;
}

function compileTargetContinuity(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): ReturnType<typeof compileContinuityMaterials> | null {
  if (input.targetKind === "image_flow") return null;
  if (input.targetKind === "storyboard") {
    return compileContinuityMaterials(db, {
      projectId: input.projectId,
      target: { kind: "storyboard", id: input.targetId },
    });
  }
  const generationPlan = inferredAssetGenerationPlan(db, input);
  if (!generationPlan) return null;
  return compileContinuityMaterials(db, {
    projectId: input.projectId,
    target: { kind: input.targetKind, id: input.targetId, generationPlan },
  });
}

function legacyRole(material: MaterialRef): IntentMaterial["role"] | null {
  if (material.semanticRole === "identity") return "identity_ref";
  if (material.semanticRole === "style") return "style_ref";
  if (material.semanticRole === "first_frame") return "first_frame";
  if (material.semanticRole === "last_frame") return "last_frame";
  if (material.semanticRole === "scene" || material.semanticRole === "prop") return "identity_ref";
  return null;
}

function projectContinuityForLegacyTransport(
  db: MarkArtLandDb,
  compiled: CompiledContinuityMaterials,
): {
  material: IntentMaterial[];
  diagnostics: ImageMaterialProjectionDiagnostic[];
} {
  const material: IntentMaterial[] = [];
  const diagnostics: ImageMaterialProjectionDiagnostic[] = [];
  for (const reference of compiled.manifest.materials) {
    const value = compiled.locations[reference.materialId];
    if (!value) {
      if (reference.modality === "text") {
        diagnostics.push({
          code: "text_material_not_transportable",
          materialId: reference.materialId,
          semanticRole: reference.semanticRole,
          message: "canonical text evidence remains in the manifest and has no legacy media slot",
        });
      }
      continue;
    }
    const role = legacyRole(reference);
    if (!role) continue;
    if (reference.semanticRole === "scene" || reference.semanticRole === "prop") {
      diagnostics.push({
        code: "semantic_role_projected",
        materialId: reference.materialId,
        semanticRole: reference.semanticRole,
        message: `${reference.semanticRole} is projected to identity_ref only at the legacy transport boundary`,
      });
    }
    let label: string | undefined;
    if (reference.assetId) {
      label =
        db.select({ name: assets.name }).from(assets).where(eq(assets.id, reference.assetId)).get()
          ?.name ??
        db
          .select({ name: derivedAssets.name })
          .from(derivedAssets)
          .where(eq(derivedAssets.id, reference.assetId))
          .get()?.name;
    }
    material.push({ role, value, ...(label ? { label } : {}) });
  }
  return { material, diagnostics };
}

export function compileImageGenerationRequest(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): CompiledImageGenerationIntent {
  const continuityResult = compileTargetContinuity(db, input);
  let continuity: CompiledContinuityMaterials | null = null;
  const projectionDiagnostics: ImageMaterialProjectionDiagnostic[] = [];
  if (continuityResult) {
    if (continuityResult.ok) continuity = continuityResult.value;
    else if (input.strictContinuity) throw new Error(continuityResult.code);
    else {
      projectionDiagnostics.push({
        code: "continuity_compilation_unavailable",
        message: `${continuityResult.code}: ${continuityResult.message}`,
      });
    }
  }
  const target = imageIntentTarget(
    db,
    input.projectId,
    input.targetKind,
    input.targetId,
    continuity,
  );
  const envelope = buildGenerationEnvelope(db, input.projectId, input.targetKind, {
    aspect: target.aspect,
    resolution: target.resolution,
  });
  const basePrompt = envelope.injectPositiveStyle
    ? appendPhraseOnce(target.prompt, envelope.positiveStyle)
    : target.prompt;
  const instruction = input.instruction?.trim() ?? "";
  const text = instruction ? [basePrompt, instruction].filter(Boolean).join("\n\n") : basePrompt;
  const projected = continuity ? projectContinuityForLegacyTransport(db, continuity) : null;
  if (projected) projectionDiagnostics.push(...projected.diagnostics);
  else if (input.targetKind !== "image_flow") {
    projectionDiagnostics.push({
      code: "legacy_projection",
      message: "canonical continuity was unavailable; legacy target material was retained",
    });
  }
  const targetMaterial = projected?.material ?? target.material;
  const material =
    instruction && target.currentImage
      ? [
          { role: "identity_ref" as const, value: target.currentImage },
          ...targetMaterial.filter(
            (ref) => !(ref.role === "identity_ref" && ref.value === target.currentImage),
          ),
        ]
      : targetMaterial;
  const dedupedMaterial = material.filter(
    (ref, index, refs) =>
      refs.findIndex(
        (candidate) => candidate.role === ref.role && candidate.value === ref.value,
      ) === index,
  );

  const intent = GenerationIntentSchema.parse({
    modality: "image",
    content: { text, negative: envelope.negativeStyle ?? "" },
    aspect: envelope.aspect,
    resolution: envelope.resolution,
    material: dedupedMaterial,
  });
  return { intent, continuity, projectionDiagnostics };
}

/** Compatibility wrapper for legacy callers; T024 consumes the detailed request. */
export function compileImageGenerationIntent(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): GenerationIntent {
  return compileImageGenerationRequest(db, input).intent;
}

function projectImageQuality(db: MarkArtLandDb, projectId: string): string | null {
  return (
    db
      .select({ imageQuality: projects.imageQuality })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.imageQuality ?? null
  );
}

function appendPhraseOnce(prompt: string, phrase: string | null): string {
  const cleanPrompt = prompt.trim();
  const cleanPhrase = phrase?.trim();
  if (!cleanPhrase) return cleanPrompt;
  if (cleanPrompt.includes(cleanPhrase)) return cleanPrompt;
  return cleanPrompt ? `${cleanPrompt}, ${cleanPhrase}` : cleanPhrase;
}

/**
 * Same structural gate `promptGeneration.ts::compilePromptOutput` applies to a
 * freshly-authored prompt, re-applied at image-dispatch time. The standard
 * service authors `assets.prompt` asynchronously (`autoEnqueueObjectPrompt`) —
 * a task-center job with no ordering guarantee against an image-generation
 * task for the same object, and best-effort (silently skipped when a style
 * skill/model is missing). Either way an image can be dispatched while
 * `assets.prompt` is still empty/interim, in which case this falls back to
 * the raw `description`. Without re-checking here, that race or gap silently
 * drops the character/prop/scene turnaround structure — exactly the shape of
 * "one object's image looks fine, another doesn't" reported in practice.
 * Scoped to base assets only: derived assets have no single deterministic
 * shape (costume/expression/pose/prop-derivative all differ) and forcing a
 * turnaround template on them would corrupt single-pose derivatives.
 */
function structuredAssetPrompt(type: string, prompt: string): string {
  if (!isArtManualAssetType(type)) return prompt;
  return promptLooksPolished(type, prompt) ? prompt : compileAssetImagePrompt(type, prompt);
}

function normalizeVisualAssetPromptCanvas(prompt: string): string {
  const cleaned = prompt
    .replace(
      /(?:画面比例|画幅|画布)\s*[:：]?\s*(?:建议|默认|固定|强制)?\s*(?:4:1|3:1|16:4|1:1)(?:\s*或\s*(?:4:1|3:1|16:4|1:1))?[^,，。；;\n]*/gi,
      "画面比例 16:9",
    )
    .replace(
      /(?:aspect ratio|canvas)\s*[:：]?\s*(?:4:1|3:1|16:4|1:1)[^,，。；;\n]*/gi,
      "16:9 canvas",
    )
    .trim();
  return appendPhraseOnce(cleaned, "16:9 canvas");
}

function imageIntentTarget(
  db: MarkArtLandDb,
  projectId: string,
  kind: GenerationTargetKind,
  id: string,
  continuity: CompiledContinuityMaterials | null,
): {
  prompt: string;
  aspect: string | null;
  resolution: string | null;
  material: IntentMaterial[];
  currentImage: string | null;
} {
  switch (kind) {
    case "asset": {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get();
      if (!row) throw new Error(`Asset not found: ${id}`);
      return {
        prompt: normalizeVisualAssetPromptCanvas(
          structuredAssetPrompt(row.type, row.prompt || row.description),
        ),
        aspect: assetSheetAspectForType(row.type),
        resolution: null,
        material: [],
        currentImage: row.generatedImagePath ?? row.referenceImagePath,
      };
    }
    case "derived_asset": {
      const row = db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
        .get();
      if (!row) throw new Error(`Derived asset not found: ${id}`);
      const base = db
        .select({
          type: assets.type,
          name: assets.name,
          generated: assets.generatedImagePath,
          reference: assets.referenceImagePath,
        })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
        .get();
      const baseReference = row.referenceImagePath ?? base?.generated ?? base?.reference ?? null;
      return {
        prompt: normalizeVisualAssetPromptCanvas(row.prompt),
        aspect: assetSheetAspectForType(base?.type ?? "character"),
        resolution: null,
        material: baseReference
          ? [{ role: "identity_ref", value: baseReference, label: base?.name }]
          : [],
        currentImage: row.generatedImagePath ?? baseReference,
      };
    }
    case "storyboard": {
      const row = db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
        .get();
      if (!row) throw new Error(`Storyboard not found: ${id}`);
      const refs = continuity
        ? storyboardPromptRefsFromManifest(db, continuity.manifest.materials)
        : [];
      return {
        prompt: compileStoryboardImagePrompt({
          prompt: row.visualPrompt,
          refs,
          catalog: assetMentionCatalog(db, row.projectId),
        }).prompt,
        aspect: projectVideoRatio(db, row.projectId),
        resolution: null,
        material: continuity
          ? []
          : resolveStoryboardContinuityMaterial(db, { projectId, storyboardId: id }),
        currentImage: row.imagePath,
      };
    }
    case "image_flow": {
      const row = db
        .select()
        .from(imageFlows)
        .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
        .get();
      if (!row) throw new Error(`Image flow not found: ${id}`);
      const references = Array.isArray(row.referenceImagePaths) ? row.referenceImagePaths : [];
      return {
        prompt: row.prompt,
        aspect: row.aspectRatio,
        resolution: row.quality,
        material: references.map((value) => ({ role: "identity_ref", value })),
        currentImage: row.resultImagePath,
      };
    }
  }
}

function assetMentionCatalog(db: MarkArtLandDb, projectId: string) {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

function storyboardPromptRefsFromManifest(
  db: MarkArtLandDb,
  materials: readonly MaterialRef[],
): StoryboardAssetRef[] {
  return materials.flatMap((material): StoryboardAssetRef[] => {
    if (!material.assetId || material.modality !== "image") return [];
    if (!["scene", "identity", "prop"].includes(material.semanticRole)) return [];
    const derived = db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(eq(derivedAssets.id, material.assetId))
      .get();
    return [
      {
        assetId: material.assetId,
        assetKind: derived ? "derived_asset" : "asset",
        order: material.order,
      },
    ];
  });
}
