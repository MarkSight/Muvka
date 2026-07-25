import type { TaskType } from "./enums.js";

export type TaskAvailability = "public" | "internal" | "legacy" | "disabled";

export type TaskEntrypoint =
  | "page_route"
  | "agent_tool"
  | "standard_prompt_service"
  | "worker_internal"
  | "worker_legacy_drain"
  | "none";

export type TaskCapabilityStage =
  | "project"
  | "novel"
  | "script"
  | "production"
  | "asset"
  | "storyboard"
  | "prompt"
  | "video"
  | "audio"
  | "delivery";

export interface TaskCapability {
  type: TaskType;
  stage: TaskCapabilityStage;
  availability: TaskAvailability;
  creatableEntrypoints: readonly TaskEntrypoint[];
  agentCreatable: boolean;
  legacyDrain: boolean;
  replacement?: string;
  disabledReason?: string;
}

export type TaskCreationError =
  | { code: "legacy_task_type"; type: TaskType; replacement: string }
  | { code: "disabled_task_type"; type: TaskType; reason: string }
  | { code: "wrong_entrypoint"; type: TaskType; expected: readonly TaskEntrypoint[] };

export type TaskCreationPolicy =
  | { ok: true; capability: TaskCapability }
  | { ok: false; error: TaskCreationError };

const TASK_CAPABILITIES = {
  creative_document_generation: {
    type: "creative_document_generation",
    stage: "script",
    availability: "internal",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  story_bible_generation: {
    type: "story_bible_generation",
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_outline_generation: {
    type: "chapter_outline_generation",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_writing: {
    type: "chapter_writing",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  chapter_event_extraction: {
    type: "chapter_event_extraction",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  asset_extraction: {
    type: "asset_extraction",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  prompt_generation: {
    type: "prompt_generation",
    stage: "prompt",
    availability: "internal",
    creatableEntrypoints: ["standard_prompt_service"],
    agentCreatable: false,
    legacyDrain: false,
    replacement: "generate_object_prompt",
  },
  asset_image_generation: {
    type: "asset_image_generation",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  derived_asset_generation: {
    type: "derived_asset_generation",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  storyboard_image_generation: {
    type: "storyboard_image_generation",
    stage: "storyboard",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  image_flow_generation: {
    type: "image_flow_generation",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  video_prompt_generation: {
    type: "video_prompt_generation",
    stage: "video",
    availability: "legacy",
    creatableEntrypoints: ["worker_legacy_drain"],
    agentCreatable: false,
    legacyDrain: true,
    replacement: "generate_object_prompt",
  },
  video_generation: {
    type: "video_generation",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  voice_binding: {
    type: "voice_binding",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  tts_generation: {
    type: "tts_generation",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  export: {
    type: "export",
    stage: "delivery",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Export is not available in this build yet; use the video tracks workspace until delivery export is wired.",
  },
  // --- Scenario-specific task types (Phase 1.2) ---
  // video_course scenario
  lesson_plan_generation: {
    type: "lesson_plan_generation",
    stage: "script",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  slide_generation: {
    type: "slide_generation",
    stage: "production",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  avatar_generation: {
    type: "avatar_generation",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // ad_series scenario
  concept_generation: {
    type: "concept_generation",
    stage: "script",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  variant_generation: {
    type: "variant_generation",
    stage: "production",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // game_video scenario
  level_generation: {
    type: "level_generation",
    stage: "script",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  gameplay_capture: {
    type: "gameplay_capture",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  branch_design_generation: {
    type: "branch_design_generation",
    stage: "script",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  branch_assembly: {
    type: "branch_assembly",
    stage: "production",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
} as const satisfies Record<TaskType, TaskCapability>;

export function taskCapability(type: TaskType): TaskCapability {
  return TASK_CAPABILITIES[type];
}

export function taskAvailability(type: TaskType): TaskAvailability {
  return taskCapability(type).availability;
}

export function allTaskCapabilities(): TaskCapability[] {
  return Object.values(TASK_CAPABILITIES);
}

export function assertTaskCreatable(input: {
  type: TaskType;
  entrypoint: TaskEntrypoint;
}): TaskCreationPolicy {
  const capability = taskCapability(input.type);
  if (capability.availability === "legacy") {
    return {
      ok: false,
      error: {
        code: "legacy_task_type",
        type: input.type,
        replacement: capability.replacement ?? "Use the supported replacement entrypoint.",
      },
    };
  }
  if (capability.availability === "disabled") {
    return {
      ok: false,
      error: {
        code: "disabled_task_type",
        type: input.type,
        reason: capability.disabledReason ?? "This task type is disabled.",
      },
    };
  }
  if (!capability.creatableEntrypoints.includes(input.entrypoint)) {
    return {
      ok: false,
      error: {
        code: "wrong_entrypoint",
        type: input.type,
        expected: capability.creatableEntrypoints,
      },
    };
  }
  return { ok: true, capability };
}
