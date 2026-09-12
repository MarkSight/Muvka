import { z } from "zod";
import { canonicalJsonStringify } from "./canonicalJson.js";
import { defaultStableHash } from "./productionMedia.js";

const NonEmptyTextSchema = z.string().trim().min(1);
const MediaVersionIdSchema = NonEmptyTextSchema.max(128);

export const GenerationModalitySchema = z.enum(["image", "video"]);
export type GenerationModality = z.infer<typeof GenerationModalitySchema>;

export const CreationGenerationModeSchema = z.enum([
  "text",
  "first",
  "last",
  "first_last",
  "reference",
  "edit",
  "extend",
  "regenerate",
]);
export type CreationGenerationMode = z.infer<typeof CreationGenerationModeSchema>;

export const GenerationInputRoleSchema = z.enum([
  "first_frame",
  "last_frame",
  "reference_image",
  "reference_video",
  "reference_audio",
  "edit_target",
]);
export type GenerationInputRole = z.infer<typeof GenerationInputRoleSchema>;

export const GenerationRecipeInputSchema = z
  .object({
    mediaVersionId: MediaVersionIdSchema,
    role: GenerationInputRoleSchema,
    ordinal: z.number().int().nonnegative(),
    label: z.string().trim().min(1).max(160).optional(),
    frozenHash: NonEmptyTextSchema.max(128),
    sourceScopeId: NonEmptyTextSchema.max(128).optional(),
  })
  .strict();
export type GenerationRecipeInput = z.infer<typeof GenerationRecipeInputSchema>;

export const ImageGenerationOutputSchema = z
  .object({
    count: z.number().int().min(1).max(8),
    aspect: NonEmptyTextSchema.max(32),
    resolution: NonEmptyTextSchema.max(32),
    format: z.enum(["png", "jpeg", "webp"]),
  })
  .strict();

export const VideoFrameRatePolicySchema = z.enum(["provider_native", "24fps"]);
export const VideoAudioIntentSchema = z.enum(["silent", "native"]);

export const VideoGenerationOutputSchema = z
  .object({
    durationSec: z.number().int().min(1).max(300),
    aspect: z.union([NonEmptyTextSchema.max(32), z.literal("adaptive")]),
    resolution: NonEmptyTextSchema.max(32),
    frameRatePolicy: VideoFrameRatePolicySchema,
    audioIntent: VideoAudioIntentSchema,
    format: z.enum(["mp4", "webm", "mov"]),
  })
  .strict();

export const GenerationRecipeControlsSchema = z
  .object({
    seed: z.number().int().min(0).max(4_294_967_295).optional(),
    promptEnhancement: z.boolean(),
    watermark: z.boolean().optional(),
    economyMode: z.boolean().optional(),
  })
  .strict();

export const GenerationRecipeSelectionSchema = z.discriminatedUnion("policy", [
  z
    .object({
      policy: z.literal("auto"),
    })
    .strict(),
  z
    .object({
      policy: z.literal("pinned"),
      providerId: NonEmptyTextSchema.max(128),
      modelName: NonEmptyTextSchema.max(256),
    })
    .strict(),
]);

const RecipeCommonShape = {
  mode: CreationGenerationModeSchema,
  prompt: z
    .object({
      text: z.string().trim().max(20_000),
      negative: z.string().trim().max(10_000).optional(),
    })
    .strict(),
  inputs: z.array(GenerationRecipeInputSchema).max(32),
  controls: GenerationRecipeControlsSchema,
  selection: GenerationRecipeSelectionSchema,
};

const ImageGenerationRecipeSchema = z
  .object({
    modality: z.literal("image"),
    ...RecipeCommonShape,
    output: z.object({ image: ImageGenerationOutputSchema }).strict(),
  })
  .strict();

const VideoGenerationRecipeSchema = z
  .object({
    modality: z.literal("video"),
    ...RecipeCommonShape,
    output: z.object({ video: VideoGenerationOutputSchema }).strict(),
  })
  .strict();

const StructurallyValidGenerationRecipeSchema = z.discriminatedUnion("modality", [
  ImageGenerationRecipeSchema,
  VideoGenerationRecipeSchema,
]);

export const GenerationRecipeSchema = StructurallyValidGenerationRecipeSchema.superRefine(
  (recipe, context) => {
    const ordinals = new Set<number>();
    const identities = new Set<string>();
    for (const [index, input] of recipe.inputs.entries()) {
      if (ordinals.has(input.ordinal)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index, "ordinal"],
          message: "generation_input_ordinal_duplicate",
        });
      }
      ordinals.add(input.ordinal);
      const identity = `${input.mediaVersionId}:${input.role}`;
      if (identities.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index],
          message: "generation_input_role_duplicate",
        });
      }
      identities.add(identity);
      if (
        recipe.modality === "image" &&
        ["first_frame", "last_frame", "reference_video", "reference_audio"].includes(input.role)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index, "role"],
          message: "generation_input_role_modality_mismatch",
        });
      }
    }

    const roles = new Set(recipe.inputs.map((input) => input.role));
    const requireRole = (role: GenerationInputRole, message: string) => {
      if (!roles.has(role)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["inputs"], message });
      }
    };
    if (recipe.mode === "first") requireRole("first_frame", "generation_first_frame_required");
    if (recipe.mode === "last") requireRole("last_frame", "generation_last_frame_required");
    if (recipe.mode === "first_last") {
      requireRole("first_frame", "generation_first_frame_required");
      requireRole("last_frame", "generation_last_frame_required");
    }
    if (
      recipe.mode === "reference" &&
      !recipe.inputs.some((input) => input.role.startsWith("reference_"))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputs"],
        message: "generation_reference_required",
      });
    }
    if (["edit", "regenerate"].includes(recipe.mode)) {
      requireRole("edit_target", "generation_edit_target_required");
    }
    if (recipe.mode === "extend" && !roles.has("edit_target") && !roles.has("reference_video")) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputs"],
        message: "generation_extend_source_required",
      });
    }
    if (recipe.prompt.text.length === 0 && recipe.inputs.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prompt", "text"],
        message: "generation_prompt_or_input_required",
      });
    }
  },
);
export type GenerationRecipe = z.infer<typeof GenerationRecipeSchema>;

/** Parses, trims and orders inputs without changing their declared ordinals. */
export function normalizeGenerationRecipe(input: unknown): GenerationRecipe {
  const recipe = GenerationRecipeSchema.parse(input);
  return {
    ...recipe,
    inputs: [...recipe.inputs].sort(
      (left, right) =>
        left.ordinal - right.ordinal ||
        left.role.localeCompare(right.role) ||
        left.mediaVersionId.localeCompare(right.mediaVersionId),
    ),
  };
}

export function canonicalGenerationRecipe(input: unknown): string {
  return canonicalJsonStringify(normalizeGenerationRecipe(input));
}

/** Deterministic in-process fingerprint. Persistence owners may inject SHA-256. */
export function generationRecipeFingerprint(
  input: unknown,
  hash: (canonical: string) => string = defaultStableHash,
): string {
  return hash(canonicalGenerationRecipe(input));
}
