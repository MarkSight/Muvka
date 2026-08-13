import { z } from "zod";
import { CameraMovement, GenerationState, ShotSize } from "./enums.js";

export const MotionRegionSchema = z.object({
  id: z.string().min(1),
  label: z.string().default(""),
  anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  horizontal: z.number().int().min(-100).max(100).multipleOf(50).default(0),
  vertical: z.number().int().min(-100).max(100).multipleOf(50).default(0),
  proximity: z.number().int().min(-100).max(100).multipleOf(50).default(0),
});
export type MotionRegion = z.infer<typeof MotionRegionSchema>;

/**
 * Structured video description for one storyboard shot. This is the single
 * source of truth from which model-specific video prompts are generated.
 * Builders may only reformat this data — never invent assets, dialogue,
 * shots, or plot.
 */
export const VideoDescSchema = z.object({
  visual: z.string().default(""),
  scene: z.string().default(""),
  /** asset ids appearing in the shot */
  assetIds: z.array(z.string()).default([]),
  shotSize: ShotSize.default("medium"),
  cameraMovement: CameraMovement.default("static"),
  cameraIntensity: z.enum(["low", "medium", "high"]).default("medium"),
  motionRegions: z.array(MotionRegionSchema).max(5).default([]),
  characterAction: z.string().default(""),
  emotion: z.string().default(""),
  lighting: z.string().default(""),
  dialogue: z
    .array(
      z.object({
        characterAssetId: z.string().nullable().default(null),
        speaker: z.string(),
        line: z.string(),
        /** dialogue | narration | inner_voice */
        kind: z.string().default("dialogue"),
      }),
    )
    .default([]),
  soundEffects: z.array(z.string()).default([]),
});
export type VideoDesc = Omit<
  z.infer<typeof VideoDescSchema>,
  "cameraIntensity" | "motionRegions"
> & {
  cameraIntensity?: "low" | "medium" | "high";
  motionRegions?: MotionRegion[];
};

export const RetryRecordSchema = z.object({
  at: z.number(),
  reason: z.string().default(""),
});

export const StoryboardSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** durable owner: the script episode this row was generated from */
  scriptEpisodeId: z.string().nullable().default(null),
  /** display/order only — the relational key is scriptEpisodeId */
  episode: z.number().int().positive().default(1),
  sceneNo: z.number().int().nonnegative().default(0),
  order: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().default(3),
  /** which video track this shot belongs to */
  trackId: z.string().nullable().default(null),
  visualPrompt: z.string().default(""),
  videoDesc: VideoDescSchema.default({}),
  relatedAssetIds: z.array(z.string()).default([]),
  imagePath: z.string().nullable().default(null),
  needsImageGeneration: z.boolean().default(true),
  generationState: GenerationState.default("idle"),
  failureReason: z.string().nullable().default(null),
  retries: z.array(RetryRecordSchema).default([]),
  /** subtitle text shown over this shot */
  subtitle: z.string().default(""),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Storyboard = z.infer<typeof StoryboardSchema>;

/**
 * Ordered StoryboardRow N:N Asset join (replaces relatedAssetIds JSON).
 * `order` is meaningful: storyboard image generation feeds the linked asset
 * images to the image model as reference images in exactly this order.
 */
export const StoryboardAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  storyboardId: z.string(),
  assetId: z.string(),
  /** base asset or derived asset */
  assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  order: z.number().int().nonnegative().default(0),
});
export type StoryboardAsset = z.infer<typeof StoryboardAssetSchema>;
