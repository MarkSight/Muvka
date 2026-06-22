import { z } from "zod";
import { GenerationState, VideoTrackReferenceKind } from "./enums.js";

export const VideoCandidateState = z.enum([
  ...GenerationState.options,
  "remote_pending",
  "abandoned_pending",
  "expired",
  "ignored",
]);
export type VideoCandidateState = z.infer<typeof VideoCandidateState>;

export const VideoCandidateSchema = z.object({
  id: z.string(),
  trackId: z.string(),
  projectId: z.string(),
  filePath: z.string().nullable().default(null),
  /** provider-side job id while generating */
  remoteJobId: z.string().nullable().default(null),
  state: VideoCandidateState.default("idle"),
  errorReason: z.string().nullable().default(null),
  durationSec: z.number().nonnegative().default(0),
  createdAt: z.number(),
});
export type VideoCandidate = z.infer<typeof VideoCandidateSchema>;

/**
 * A video track: one slot in the final cut. Holds the prompt and inputs for
 * generation, all candidate results, and the user's selected take.
 */
export const VideoTrackSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** durable owner: the script episode this track belongs to */
  scriptEpisodeId: z.string().nullable().default(null),
  order: z.number().int().nonnegative(),
  /**
   * Legacy single-storyboard link. New code should use the ordered
   * video_track_storyboards join — one track may aggregate several rows.
   */
  storyboardId: z.string().nullable().default(null),
  prompt: z.string().default(""),
  referenceAssetIds: z.array(z.string()).default([]),
  storyboardImagePath: z.string().nullable().default(null),
  lastFrameImagePath: z.string().nullable().default(null),
  durationSec: z.number().nonnegative().default(5),
  model: z.string().nullable().default(null),
  selectedCandidateId: z.string().nullable().default(null),
  state: GenerationState.default("idle"),
  failureReason: z.string().nullable().default(null),
  /** bound audio asset ids: dialogue / narration / bgm */
  audioAssetIds: z.array(z.string()).default([]),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type VideoTrack = z.infer<typeof VideoTrackSchema>;

/**
 * Ordered VideoTrack 1:N StoryboardRow membership. A single video generation
 * unit may be built from multiple storyboard rows sharing one track group.
 */
export const VideoTrackStoryboardSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  videoTrackId: z.string(),
  storyboardId: z.string(),
  order: z.number().int().nonnegative().default(0),
});
export type VideoTrackStoryboard = z.infer<typeof VideoTrackStoryboardSchema>;

/**
 * Ordered VideoTrack N:N media reference (replaces referenceAssetIds /
 * audioAssetIds JSON). `role` describes how the reference is used, e.g.
 * "first_frame", "last_frame", "reference_image", "voice", "bgm".
 */
export const VideoTrackReferenceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  videoTrackId: z.string(),
  sourceKind: VideoTrackReferenceKind,
  sourceId: z.string(),
  role: z.string().default("reference_image"),
  order: z.number().int().nonnegative().default(0),
});
export type VideoTrackReference = z.infer<typeof VideoTrackReferenceSchema>;
