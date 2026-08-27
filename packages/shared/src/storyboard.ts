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

/** Stage (site) size bounds, in meters. */
export const BLOCKING_STAGE_LIMITS = { minM: 1, maxM: 200 } as const;
/** Max actor markers a single blocking layout may hold. */
export const BLOCKING_MAX_ACTORS = 12;

const BlockingCameraPoseSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    heightM: z.number().min(0).max(20),
    facingDeg: z.number().min(0).max(359),
  })
  .strict();
export type BlockingCameraPose = z.infer<typeof BlockingCameraPoseSchema>;

export const BlockingActorSchema = z
  .object({
    id: z.string().min(1),
    /** null = text-only character, not backed by any asset */
    assetId: z.string().nullable(),
    label: z.string().min(1).max(64),
    x: z.number(),
    y: z.number(),
    facingDeg: z.number().min(0).max(359),
  })
  .strict();
export type BlockingActor = z.infer<typeof BlockingActorSchema>;

export const BlockingCameraSchema = BlockingCameraPoseSchema.extend({
  shotSize: ShotSize.default("medium"),
  /** motion end pose; null = fixed camera, no movement */
  endPose: BlockingCameraPoseSchema.nullable().default(null),
}).strict();
export type BlockingCamera = z.infer<typeof BlockingCameraSchema>;

/**
 * Populated spatial blocking layout for one storyboard shot: stage size,
 * actor markers, and camera pose/motion. `{}` (see StoryboardBlockingSchema)
 * means "no blocking" and is handled separately — this schema only shapes
 * the non-empty case.
 */
const PopulatedStoryboardBlockingSchema = z
  .object({
    version: z.literal(1),
    stage: z
      .object({
        widthM: z.number().min(BLOCKING_STAGE_LIMITS.minM).max(BLOCKING_STAGE_LIMITS.maxM),
        depthM: z.number().min(BLOCKING_STAGE_LIMITS.minM).max(BLOCKING_STAGE_LIMITS.maxM),
      })
      .strict(),
    actors: z
      .array(BlockingActorSchema)
      .max(BLOCKING_MAX_ACTORS)
      .default([])
      .superRefine((actors, ctx) => {
        const seen = new Set<string>();
        for (const actor of actors) {
          if (seen.has(actor.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `duplicate actors[].id: ${actor.id}`,
            });
            return;
          }
          seen.add(actor.id);
        }
      }),
    camera: BlockingCameraSchema,
  })
  .strict();
export type PopulatedStoryboardBlocking = z.infer<typeof PopulatedStoryboardBlockingSchema>;

/**
 * Versioned spatial blocking contract for one storyboard shot (A-1).
 * `{}` is a legal value meaning "no blocking data" (A-D1) — every other
 * shape must satisfy {@link PopulatedStoryboardBlockingSchema} in full.
 * Parsing throws on any invalid input; callers must not fall back to `{}`
 * on failure (fail-closed, see promptGeneration.ts's blocking node).
 */
export const StoryboardBlockingSchema = z.union([
  z.object({}).strict(),
  PopulatedStoryboardBlockingSchema,
]);
export type StoryboardBlocking = z.infer<typeof StoryboardBlockingSchema>;

/** True when `blocking` carries no spatial data (A-D1: no dependency node, no prompt change). */
export function isEmptyBlocking(blocking: StoryboardBlocking): blocking is Record<string, never> {
  return Object.keys(blocking).length === 0;
}
