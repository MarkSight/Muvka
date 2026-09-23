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

/** Sources that can contribute durable facts to an asset visual specification. */
export const AssetVisualSourceTypeSchema = z.enum([
  "story_setting",
  "character_setting",
  "world_setting",
  "episode_workspace",
  "script",
  "event_summary",
  "manual",
]);
export type AssetVisualSourceType = z.infer<typeof AssetVisualSourceTypeSchema>;

export const AssetVisualSourceRefSchema = z
  .object({
    sourceType: AssetVisualSourceTypeSchema,
    sourceId: z.string().trim().min(1).max(256),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    episodeNumber: z.number().int().positive().optional(),
  })
  .strict();
export type AssetVisualSourceRef = z.infer<typeof AssetVisualSourceRefSchema>;

function dedupeAssetVisualSourceRefs(
  refs: readonly AssetVisualSourceRef[],
): AssetVisualSourceRef[] {
  const unique = new Map<string, AssetVisualSourceRef>();
  for (const ref of refs) {
    const key = `${ref.sourceType}\u0000${ref.sourceId}\u0000${ref.contentHash}\u0000${ref.episodeNumber ?? ""}`;
    if (!unique.has(key)) unique.set(key, ref);
  }
  return [...unique.values()];
}

const visualText = z.string().trim().min(1).max(2_000);
const visualTextList = z.array(visualText).max(64).default([]);
const assetVisualCommonShape = {
  version: z.literal(1),
  canonicalName: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
  sourceRefs: z
    .array(AssetVisualSourceRefSchema)
    .max(256)
    .default([])
    .transform(dedupeAssetVisualSourceRefs),
  lockedFields: z.array(z.string().trim().min(1).max(100)).max(64).default([]),
  negativeTraits: visualTextList,
};

export const CharacterVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("character"),
    immutableTraits: visualTextList,
    silhouette: visualText.optional(),
    face: visualText.optional(),
    bodyProportions: visualText.optional(),
    defaultCostume: visualTextList,
    signatureMarks: visualTextList,
  })
  .strict();

export const SceneVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("scene"),
    topology: visualText.optional(),
    anchors: visualTextList,
    zones: visualTextList,
    entrances: visualTextList,
    cameraAxes: visualTextList,
    defaultTimeOfDay: visualText.optional(),
    defaultWeather: visualText.optional(),
  })
  .strict();

export const PropVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("prop"),
    geometry: visualText.optional(),
    material: visualText.optional(),
    palette: visualTextList,
    scale: visualText.optional(),
    ownerCharacterIds: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
    interactionConstraints: visualTextList,
  })
  .strict();

const lockableVisualFields = {
  character: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "immutableTraits",
    "silhouette",
    "face",
    "bodyProportions",
    "defaultCostume",
    "signatureMarks",
  ]),
  scene: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "topology",
    "anchors",
    "zones",
    "entrances",
    "cameraAxes",
    "defaultTimeOfDay",
    "defaultWeather",
  ]),
  prop: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "geometry",
    "material",
    "palette",
    "scale",
    "ownerCharacterIds",
    "interactionConstraints",
  ]),
} as const;

export const AssetVisualSpecSchema = z
  .discriminatedUnion("kind", [
    CharacterVisualSpecSchema,
    SceneVisualSpecSchema,
    PropVisualSpecSchema,
  ])
  .superRefine((spec, context) => {
    const seen = new Set<string>();
    for (const field of spec.lockedFields) {
      if (seen.has(field)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate locked field: ${field}`,
          path: ["lockedFields"],
        });
      } else if (!lockableVisualFields[spec.kind].has(field)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `unknown locked field for ${spec.kind}: ${field}`,
          path: ["lockedFields"],
        });
      }
      seen.add(field);
    }
  });
export type AssetVisualSpec = z.infer<typeof AssetVisualSpecSchema>;

export type AssetVisualSpecReadResult =
  | { status: "available"; value: AssetVisualSpec }
  | { status: "unavailable"; reason: "missing" | "invalid" | "unsupported_version" };

/**
 * Read a canonical visual spec without coercing malformed or future-version
 * legacy JSON into an empty/default specification.
 */
export function readAssetVisualSpec(
  structured: AssetStructured | undefined,
): AssetVisualSpecReadResult {
  const raw = structured?.visualSpec;
  if (raw === undefined) return { status: "unavailable", reason: "missing" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "unavailable", reason: "invalid" };
  }
  if ((raw as { version?: unknown }).version !== 1) {
    return { status: "unavailable", reason: "unsupported_version" };
  }
  const parsed = AssetVisualSpecSchema.safeParse(raw);
  return parsed.success
    ? { status: "available", value: parsed.data }
    : { status: "unavailable", reason: "invalid" };
}

/** Replace only the visualSpec envelope and retain every unrelated legacy key. */
export function writeAssetVisualSpec(
  structured: AssetStructured | undefined,
  visualSpec: AssetVisualSpec,
): AssetStructured {
  return {
    ...(structured ?? {}),
    visualSpec: AssetVisualSpecSchema.parse(visualSpec),
  };
}

export function mergeAssetVisualSourceRefs(
  current: readonly AssetVisualSourceRef[],
  incoming: readonly AssetVisualSourceRef[],
): AssetVisualSourceRef[] {
  return dedupeAssetVisualSourceRefs([
    ...current.map((ref) => AssetVisualSourceRefSchema.parse(ref)),
    ...incoming.map((ref) => AssetVisualSourceRefSchema.parse(ref)),
  ]);
}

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
