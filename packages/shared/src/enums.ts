import { z } from "zod";

/** Generation lifecycle shared by assets, images, storyboards, videos, audio. */
export const GenerationState = z.enum([
  "idle",
  "queued",
  "generating",
  "succeeded",
  "failed",
  "cancelled",
]);
export type GenerationState = z.infer<typeof GenerationState>;

export const ACTIVE_GENERATION_STATES = [
  "queued",
  "generating",
] as const satisfies readonly GenerationState[];
export type ActiveGenerationState = (typeof ACTIVE_GENERATION_STATES)[number];

const ACTIVE_GENERATION_STATE_SET: ReadonlySet<unknown> = new Set(ACTIVE_GENERATION_STATES);

export function isActiveGenerationState(state: unknown): state is ActiveGenerationState {
  return ACTIVE_GENERATION_STATE_SET.has(state);
}

export const TaskState = z.enum(["pending", "running", "succeeded", "failed", "cancelled"]);
export type TaskState = z.infer<typeof TaskState>;

export const TaskType = z.enum([
  "creative_document_generation",
  "story_bible_generation",
  "chapter_outline_generation",
  "chapter_writing",
  "chapter_event_extraction",
  "asset_extraction",
  "asset_feature_extraction",
  "prompt_generation",
  "asset_image_generation",
  "derived_asset_generation",
  "storyboard_image_generation",
  "image_flow_generation",
  "video_prompt_generation",
  "video_generation",
  // Creation-home generation (首页会话式生成与项目选择 D-007/D-022): one task
  // type drives both modalities from the frozen generation request/attempt —
  // private and project scopes share this queue with the legacy project path.
  // Created server-side by the generations API (worker_internal), never by a
  // page route or agent tool.
  "creation_generation",
  "native_av_generation",
  "video_lipsync",
  "video_composite",
  "delivery_gate_check",
  "voice_binding",
  "tts_generation",
  "export",
  // --- Scenario-specific task types (Phase 1.2) ---
  // video_course scenario
  "lesson_plan_generation",
  "slide_generation",
  "avatar_generation",
  // ad_series scenario
  "concept_generation",
  "variant_generation",
  // game_video scenario
  "level_generation",
  "gameplay_capture",
  "branch_design_generation",
  "branch_assembly",
  // unified production runs: one enqueued unit of a ProductionRun operation
  // (contracts.md RUN). Entrypoint opens when the production run worker is
  // actually registered (E-06), never before.
  "production_operation",
]);
export type TaskType = z.infer<typeof TaskType>;

export const AssetType = z.enum([
  "character",
  "scene",
  "prop",
  "clip",
  "audio",
  // Phase 4.3: extended asset types for game/ad scenarios
  "environment",
  "weapon",
  "vehicle",
  "logo",
  "product_shot",
  "ui_element",
  "gameplay_clip",
  "card_art",
  "ui_capture",
]);
export type AssetType = z.infer<typeof AssetType>;

/** Derived-asset variation categories (outfit change, injured state, day/night …). */
export const DerivationKind = z.enum([
  "outfit",
  "expression",
  "injured",
  "age",
  "time_of_day",
  "damaged",
  "pose",
  "other",
]);
export type DerivationKind = z.infer<typeof DerivationKind>;

/**
 * Project-level script planning workspaces. Generated episode scripts are NOT
 * a workspace kind — they live as script_episodes rows (Project 1:N).
 */
export const ScriptWorkspaceKind = z.enum(["skeleton", "strategy", "clip_plan"]);
export type ScriptWorkspaceKind = z.infer<typeof ScriptWorkspaceKind>;

/**
 * The five production workspaces. Each is scoped to one script episode
 * (ScriptEpisode 1:N workspace kinds), not to the project.
 */
export const ProductionWorkspaceKind = z.enum([
  "shooting_plan",
  "asset_list",
  "storyboard_table",
  "storyboard_panel",
  "video_tracks",
]);
export type ProductionWorkspaceKind = z.infer<typeof ProductionWorkspaceKind>;

/** Source kinds a video track reference can point at. */
export const VideoTrackReferenceKind = z.enum([
  "asset",
  "derived_asset",
  "storyboard_image",
  "audio",
]);
export type VideoTrackReferenceKind = z.infer<typeof VideoTrackReferenceKind>;

export const ModelKind = z.enum(["text", "image", "video", "tts"]);
export type ModelKind = z.infer<typeof ModelKind>;

/** Video prompt formats supported by the prompt builders. */
export const VideoPromptFormat = z.enum([
  "multi_reference",
  "first_frame",
  "first_last_frame",
  "seedance_2",
  "wan_2_6_single_image",
  "ltx_paragraph",
  "minimax_h3_reference",
]);
export type VideoPromptFormat = z.infer<typeof VideoPromptFormat>;

export const ShotSize = z.enum([
  "extreme_wide",
  "wide",
  "full",
  "medium",
  "medium_close",
  "close_up",
  "extreme_close_up",
]);
export type ShotSize = z.infer<typeof ShotSize>;

export const CameraMovement = z.enum([
  "static",
  "pan_left",
  "pan_right",
  "tilt_up",
  "tilt_down",
  "push_in",
  "pull_out",
  "tracking",
  "handheld",
  "crane",
  "orbit",
  "zoom_in",
  "zoom_out",
]);
export type CameraMovement = z.infer<typeof CameraMovement>;

export const Locale = z.enum(["en", "zh", "ja"]);
export type Locale = z.infer<typeof Locale>;
