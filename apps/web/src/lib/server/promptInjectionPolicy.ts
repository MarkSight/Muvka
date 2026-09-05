import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  projects,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import {
  type AssetMentionCatalogItem,
  type GenerationIntent,
  GenerationIntentSchema,
  type IntentMaterial,
  type StoryboardAssetRef,
  assetSheetAspectForType,
  compileStoryboardImagePrompt,
  normalizeResolution,
} from "@markartland/shared";
import { and, asc, eq } from "drizzle-orm";
import {
  type AgentRecallContext,
  type BuildAgentRecallContextInput,
  buildAgentRecallContext,
} from "./agentRecallContext";
import { compileAssetImagePrompt, isArtManualAssetType, promptLooksPolished } from "./assetPrompt";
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

export function compileImageGenerationIntent(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    targetKind: GenerationTargetKind;
    targetId: string;
    instruction?: string;
  },
): GenerationIntent {
  const target = imageIntentTarget(db, input.projectId, input.targetKind, input.targetId);
  const envelope = buildGenerationEnvelope(db, input.projectId, input.targetKind, {
    aspect: target.aspect,
    resolution: target.resolution,
  });
  const basePrompt = envelope.injectPositiveStyle
    ? appendPhraseOnce(target.prompt, envelope.positiveStyle)
    : target.prompt;
  const instruction = input.instruction?.trim() ?? "";
  const text = instruction ? [basePrompt, instruction].filter(Boolean).join("\n\n") : basePrompt;
  const material =
    instruction && target.currentImage
      ? [
          { role: "identity_ref" as const, value: target.currentImage },
          ...target.material.filter(
            (ref) => !(ref.role === "identity_ref" && ref.value === target.currentImage),
          ),
        ]
      : target.material;
  const dedupedMaterial = material.filter(
    (ref, index, refs) =>
      refs.findIndex(
        (candidate) => candidate.role === ref.role && candidate.value === ref.value,
      ) === index,
  );

  return GenerationIntentSchema.parse({
    modality: "image",
    content: { text, negative: envelope.negativeStyle ?? "" },
    aspect: envelope.aspect,
    resolution: envelope.resolution,
    material: dedupedMaterial,
  });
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
      const refs = storyboardReferenceMaterial(db, projectId, id);
      return {
        prompt: compileStoryboardImagePrompt({
          prompt: row.visualPrompt,
          refs: refs.refs,
          catalog: assetMentionCatalog(db, row.projectId),
        }).prompt,
        aspect: projectVideoRatio(db, row.projectId),
        resolution: null,
        material: resolveStoryboardContinuityMaterial(db, { projectId, storyboardId: id }),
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

function storyboardReferenceMaterial(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): { refs: StoryboardAssetRef[]; material: IntentMaterial[] } {
  const links = db
    .select()
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all();
  const refs: StoryboardAssetRef[] = [];
  const material: IntentMaterial[] = [];
  for (const link of links) {
    if (link.assetKind === "derived_asset") {
      const row = db
        .select({
          generated: derivedAssets.generatedImagePath,
          reference: derivedAssets.referenceImagePath,
          name: derivedAssets.name,
        })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, link.assetId)))
        .get();
      const path = row?.generated ?? row?.reference;
      refs.push({ assetId: link.assetId, assetKind: "derived_asset", order: link.order });
      if (path) material.push({ role: "identity_ref", value: path, label: row?.name });
    } else {
      const row = db
        .select({
          generated: assets.generatedImagePath,
          reference: assets.referenceImagePath,
          name: assets.name,
        })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, link.assetId)))
        .get();
      const path = row?.generated ?? row?.reference;
      refs.push({ assetId: link.assetId, assetKind: "asset", order: link.order });
      if (path) material.push({ role: "identity_ref", value: path, label: row?.name });
    }
  }
  return { refs, material };
}
