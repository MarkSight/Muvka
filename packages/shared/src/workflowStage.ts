import type { TaskType } from "./enums.js";

export type WorkflowStageId =
  | "project"
  | "novel"
  | "script"
  | "production"
  | "asset"
  | "storyboard"
  | "canvas"
  | "video"
  | "audio"
  | "review"
  | "delivery";

export type WorkflowRole = "planner" | "executor" | "supervisor";

export interface WorkflowStage {
  id: WorkflowStageId;
  roles: readonly WorkflowRole[];
  requiredState: readonly string[];
  allowedTaskTypes: readonly TaskType[];
}

export const WORKFLOW_STAGES = [
  {
    id: "project",
    roles: ["planner", "executor"],
    requiredState: ["project", "novel", "project_options"],
    allowedTaskTypes: ["story_bible_generation"],
  },
  {
    id: "novel",
    roles: ["planner", "executor"],
    requiredState: ["chapters", "chapter_events", "novel_memory"],
    allowedTaskTypes: ["chapter_outline_generation", "chapter_writing", "chapter_event_extraction"],
  },
  {
    id: "script",
    roles: ["planner", "executor", "supervisor"],
    requiredState: ["script_workspace", "script_episodes", "chapter_events"],
    allowedTaskTypes: ["creative_document_generation"],
  },
  {
    id: "production",
    roles: ["planner", "executor", "supervisor"],
    requiredState: ["script_episode", "assets", "episode_production_workspace"],
    allowedTaskTypes: ["creative_document_generation"],
  },
  {
    id: "asset",
    roles: ["planner", "executor", "supervisor"],
    requiredState: ["assets", "derived_assets", "media_candidates"],
    allowedTaskTypes: [
      "asset_extraction",
      "prompt_generation",
      "asset_image_generation",
      "derived_asset_generation",
      "image_flow_generation",
    ],
  },
  {
    id: "storyboard",
    roles: ["planner", "executor", "supervisor"],
    requiredState: ["storyboards", "storyboard_assets", "scriptEpisodeId"],
    allowedTaskTypes: ["storyboard_image_generation", "prompt_generation"],
  },
  {
    id: "canvas",
    roles: ["executor"],
    requiredState: ["canvas_nodes", "canvas_links", "business_object_ids"],
    allowedTaskTypes: [
      "prompt_generation",
      "asset_image_generation",
      "derived_asset_generation",
      "storyboard_image_generation",
      "image_flow_generation",
      "video_generation",
    ],
  },
  {
    id: "video",
    roles: ["planner", "executor", "supervisor"],
    requiredState: ["video_tracks", "video_track_references", "media_candidates"],
    allowedTaskTypes: ["prompt_generation", "video_generation"],
  },
  {
    id: "audio",
    roles: ["planner", "executor"],
    requiredState: ["audio_bindings", "storyboards"],
    allowedTaskTypes: ["voice_binding", "tts_generation"],
  },
  {
    id: "review",
    roles: ["supervisor"],
    requiredState: ["audit", "tasks"],
    allowedTaskTypes: [],
  },
  {
    id: "delivery",
    roles: ["planner", "executor"],
    requiredState: ["video_candidates", "audio_candidates", "final_storage"],
    allowedTaskTypes: ["export"],
  },
] as const satisfies readonly WorkflowStage[];

export function workflowStage(id: WorkflowStageId): WorkflowStage {
  const stage = WORKFLOW_STAGES.find((item) => item.id === id);
  if (!stage) throw new Error(`Unknown workflow stage: ${id}`);
  return stage;
}
