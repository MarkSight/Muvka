import { CameraMovement, ShotSize } from "@markartland/shared";
import { z } from "zod";

/**
 * Single-row, in-place edit of one storyboard shot — the "update single within
 * the current set" path (counterpart to a full refresh). Every field optional;
 * videoDesc sub-fields merge into the existing JSON and never touch siblings.
 */
export const PatchBody = z.object({
  visualPrompt: z.string().optional(),
  videoDescription: z.string().optional(),
  durationSec: z.number().positive().optional(),
  sceneNo: z.number().int().nonnegative().optional(),
  order: z.number().int().nonnegative().optional(),
  subtitle: z.string().optional(),
  trackId: z.string().nullable().optional(),
  shotSize: ShotSize.optional(),
  cameraMovement: CameraMovement.optional(),
  cameraIntensity: z.enum(["low", "medium", "high"]).optional(),
  motionRegions: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().default(""),
        anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
        horizontal: z.number().int().min(-100).max(100).multipleOf(50).default(0),
        vertical: z.number().int().min(-100).max(100).multipleOf(50).default(0),
        proximity: z.number().int().min(-100).max(100).multipleOf(50).default(0),
      }),
    )
    .max(5)
    .optional(),
  scene: z.string().optional(),
  characterAction: z.string().optional(),
  emotion: z.string().optional(),
  soundEffects: z.array(z.string()).optional(),
  dialogue: z
    .array(
      z.object({
        characterAssetId: z.string().nullable().default(null),
        speaker: z.string().default(""),
        line: z.string(),
        kind: z.string().default("dialogue"),
      }),
    )
    .optional(),
  /** @deprecated use associatedAssetsIds */
  associateAssetsIds: z.array(z.string()).optional(),
  associatedAssetsIds: z.array(z.string()).optional(),
  /** validated against StoryboardBlockingSchema in applyStoryboardEdit (D-004 fail-closed) */
  blocking: z.unknown().optional(),
});
