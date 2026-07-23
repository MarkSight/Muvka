import type { TaskType } from "./enums.js";
import type { ScenarioWorkflowModel } from "./workflowObject.js";

/**
 * The 11 builtin workflow stages for the comic-drama production pipeline.
 * These are immutable and must never change.
 */
export type BuiltinWorkflowStageId =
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

/**
 * Scenario-specific stage node ids use the `scn:<nodeId>` format.
 * These are derived from a scenario's stageGraph nodes at runtime.
 */
export type ScenarioNodeStageId = `scn:${string}`;

/**
 * Open workflow stage id — either a builtin stage or a scenario-derived node.
 */
export type WorkflowStageId = BuiltinWorkflowStageId | ScenarioNodeStageId;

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

/**
 * Derive a WorkflowStage from a scenario's stageGraph node and its
 * capability bindings. The node's actions map to roles, and the
 * binding's taskTypes become the allowed task types.
 *
 * This enables scenario-aware Agent routing without modifying the
 * builtin WORKFLOW_STAGES array.
 */
export function scenarioWorkflowStage(model: ScenarioWorkflowModel, nodeId: string): WorkflowStage {
  const node = model.stageGraph.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`Unknown scenario stage node: ${nodeId}`);

  const binding = model.capabilityBindings.find((b) => b.nodeId === nodeId);
  const allowedTaskTypes = (binding?.taskTypes ?? []) as readonly TaskType[];

  // Derive roles from node actions and type
  const roles = new Set<WorkflowRole>();
  if (node.type === "review") {
    roles.add("supervisor");
  } else if (node.type === "input" || node.type === "edit") {
    roles.add("planner");
    roles.add("executor");
  } else {
    // generate, branch, batch, export nodes support all roles
    roles.add("planner");
    roles.add("executor");
    roles.add("supervisor");
  }
  if (node.actions.includes("review") || node.actions.includes("approve")) {
    roles.add("supervisor");
  }

  // Required state: input objects of this node
  const requiredState = node.inputObjects;

  return {
    id: `scn:${nodeId}` as ScenarioNodeStageId,
    roles: [...roles],
    requiredState,
    allowedTaskTypes,
  };
}

/**
 * Check if a stage id is a scenario-derived node id.
 */
export function isScenarioNodeStageId(id: string): id is ScenarioNodeStageId {
  return id.startsWith("scn:");
}

/**
 * Extract the node id from a scenario stage id.
 * Returns null if the id is not a scenario node stage id.
 */
export function extractScenarioNodeId(id: WorkflowStageId): string | null {
  if (!isScenarioNodeStageId(id)) return null;
  return id.slice(4);
}
