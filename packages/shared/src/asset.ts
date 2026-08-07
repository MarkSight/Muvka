import { z } from "zod";
import { AssetType, DerivationKind, GenerationState } from "./enums.js";
import { DEFAULT_RESOLUTION, DEFAULT_VIDEO_RATIO } from "./projectOptions.js";

/**
 * Structured visual evidence extracted once from an asset reference image.
 * The card is deliberately provider-neutral: providers produce the data, while
 * downstream prompt assembly decides how to render it for an engine.
 */
export const AssetFeatureCardSchema = z
  .object({
    subjectType: z.string().min(1),
    silhouette: z.string().min(1),
    palette: z.array(z.string().min(1)),
    costumeDetails: z.array(z.string().min(1)),
    props: z.array(z.string().min(1)),
    signatureMarks: z.array(z.string().min(1)),
    negativeTraits: z.array(z.string().min(1)),
    recommendedShotSizes: z.array(z.string().min(1)),
    lightingNotes: z.string().min(1),
    source: z.enum(["vision", "text_fallback"]),
    confidence: z.enum(["high", "medium", "low"]),
    modelId: z.string(),
    imageSha256: z.string(),
    promptVersion: z.string(),
    reusedFrom: z.string().min(1).optional(),
  })
  .strict();
export type AssetFeatureCard = z.infer<typeof AssetFeatureCardSchema>;

export const AssetProvenanceSchema = z.enum(["imported", "synthesized"]);
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

/**
 * Legacy asset structured values are open-ended. Keeping this parser separate
 * means adding a feature-card contract does not rewrite older JSON payloads.
 */
export const AssetStructuredSchema = z.record(z.unknown()).default({});
export type AssetStructured = z.infer<typeof AssetStructuredSchema>;

export function withAssetProvenance(
  structured: AssetStructured | undefined,
  fallback: AssetProvenance,
): AssetStructured {
  const value = structured ?? {};
  const provenance = AssetProvenanceSchema.safeParse(value.provenance);
  return { ...value, provenance: provenance.success ? provenance.data : fallback };
}

export const AssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: AssetType,
  name: z.string(),
  description: z.string().default(""),
  prompt: z.string().default(""),
  referenceImagePath: z.string().nullable().default(null),
  generatedImagePath: z.string().nullable().default(null),
  generationState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  relatedScriptIds: z.array(z.string()).default([]),
  relatedStoryboardIds: z.array(z.string()).default([]),
  /** audio assets: bound voice id from the TTS provider */
  voiceId: z.string().nullable().default(null),
  voiceBindState: GenerationState.default("idle"),
  filePath: z.string().nullable().default(null),
  structured: AssetStructuredSchema.transform((value) => withAssetProvenance(value, "imported")),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Asset = z.infer<typeof AssetSchema>;

/**
 * A variation of a base asset (outfit change, injured state, night version …).
 * Stored independently with its own prompt/reference/result so character
 * consistency and shot continuity survive across storyboards.
 */
export const DerivedAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  baseAssetId: z.string(),
  kind: DerivationKind,
  name: z.string(),
  prompt: z.string().default(""),
  referenceImagePath: z.string().nullable().default(null),
  generatedImagePath: z.string().nullable().default(null),
  generationState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  /** where this variation is meant to be used, e.g. "ep3 night chase" */
  usageScenario: z.string().default(""),
  createdAt: z.number(),
});
export type DerivedAsset = z.infer<typeof DerivedAssetSchema>;

/** Saved image-workflow run: reference images + prompt + model + style → image. */
export const ImageFlowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().default(""),
  referenceImagePaths: z.array(z.string()).default([]),
  prompt: z.string(),
  model: z.string(),
  aspectRatio: z.string().default(DEFAULT_VIDEO_RATIO),
  quality: z.string().default(DEFAULT_RESOLUTION),
  styleNote: z.string().default(""),
  resultImagePath: z.string().nullable().default(null),
  state: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  /** what this flow edits: asset | derived_asset | storyboard | keyframe */
  targetKind: z.string().nullable().default(null),
  targetId: z.string().nullable().default(null),
  createdAt: z.number(),
});
export type ImageFlow = z.infer<typeof ImageFlowSchema>;

export const AudioBindingSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  characterAssetId: z.string(),
  audioAssetId: z.string().nullable().default(null),
  ttsModel: z.string().nullable().default(null),
  voiceId: z.string().nullable().default(null),
  /** features used by auto-matching */
  matchedOn: z
    .object({
      name: z.string().default(""),
      gender: z.string().default(""),
      age: z.string().default(""),
      personality: z.string().default(""),
      identity: z.string().default(""),
      description: z.string().default(""),
    })
    .default({}),
  state: GenerationState.default("idle"),
  createdAt: z.number(),
});
export type AudioBinding = z.infer<typeof AudioBindingSchema>;
