import { type ModelKind, type TaskType, TaskType as TaskTypeSchema } from "./enums.js";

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
  modelKind: ModelKind | null;
  stage: TaskCapabilityStage;
  availability: TaskAvailability;
  creatableEntrypoints: readonly TaskEntrypoint[];
  agentCreatable: boolean;
  legacyDrain: boolean;
  replacement?: string;
  disabledReason?: string;
  /**
   * True when this build has NO real worker for the type. The workers module
   * registers a throwing placeholder for these so an orphan row fails loudly
   * instead of hanging in `pending` forever. Types disabled for other reasons
   * (e.g. `image_flow_generation`) may still have a real registered worker.
   */
  noWorker?: boolean;
}

export type TaskCreationError =
  | { code: "legacy_task_type"; type: TaskType; replacement: string }
  | { code: "disabled_task_type"; type: TaskType; reason: string }
  | { code: "wrong_entrypoint"; type: TaskType; expected: readonly TaskEntrypoint[] };

export type TaskCreationPolicy =
  | { ok: true; capability: TaskCapability }
  | { ok: false; error: TaskCreationError };

/**
 * Shared `disabledReason` for scenario task types that are declared in the
 * enum but have no worker yet. Kept as one constant so the tripwire test can
 * identify the set without hardcoding names.
 */
export const SCENARIO_TASK_DISABLED_REASON =
  "This scenario task type has no generation worker in this build yet — run the stage from its page workflow instead.";

const TASK_CAPABILITIES = {
  creative_document_generation: {
    type: "creative_document_generation",
    modelKind: "text",
    stage: "script",
    availability: "internal",
    creatableEntrypoints: ["page_route", "worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  story_bible_generation: {
    type: "story_bible_generation",
    modelKind: "text",
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_outline_generation: {
    type: "chapter_outline_generation",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_writing: {
    type: "chapter_writing",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  chapter_event_extraction: {
    type: "chapter_event_extraction",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  asset_extraction: {
    type: "asset_extraction",
    modelKind: "text",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  asset_feature_extraction: {
    type: "asset_feature_extraction",
    modelKind: "text",
    stage: "asset",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  prompt_generation: {
    type: "prompt_generation",
    modelKind: "text",
    stage: "prompt",
    availability: "internal",
    creatableEntrypoints: ["standard_prompt_service"],
    agentCreatable: false,
    legacyDrain: false,
    replacement: "generate_object_prompt",
  },
  asset_image_generation: {
    type: "asset_image_generation",
    modelKind: "image",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  derived_asset_generation: {
    type: "derived_asset_generation",
    modelKind: "image",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  storyboard_image_generation: {
    type: "storyboard_image_generation",
    modelKind: "image",
    stage: "storyboard",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // The worker and the image_flows table are complete, but no route, page or
  // canvas action inserts an image flow row — only tests do. Enqueuing this
  // task can therefore only ever fail with "Image flow not found", so the
  // entrypoints stay closed rather than advertising the capability to the agent.
  // The worker stays registered so any row from an older build still drains.
  image_flow_generation: {
    type: "image_flow_generation",
    modelKind: "image",
    stage: "asset",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Image flows have no creation entrypoint in this build — generate the image from its asset, derived asset or storyboard instead.",
  },
  video_prompt_generation: {
    type: "video_prompt_generation",
    modelKind: "video",
    stage: "video",
    availability: "legacy",
    creatableEntrypoints: ["worker_legacy_drain"],
    agentCreatable: false,
    legacyDrain: true,
    replacement: "generate_object_prompt",
  },
  video_generation: {
    type: "video_generation",
    modelKind: "video",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // Creation-home generation (首页会话式生成与项目选择 D-007/D-022): private
  // and project creation threads dispatch through this one task type and the
  // SAME TaskCenter queue as legacy project generation — no second dispatcher.
  // The frozen generation request/attempt owns provider/model truth, so this
  // task is only creatable server-side by the generations API (C-005), never
  // from a page route or agent tool.
  creation_generation: {
    type: "creation_generation",
    modelKind: null,
    stage: "video",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // The 视听创作方案 node graph (`create_native_av_task`) is declared end-to-end
  // (enum member, agent tool, i18n) but the actual dispatch path — reconciler
  // enqueue, prepared-invocation snapshotting, H3/Seedance provider adapters —
  // is still PENDING backlog (epic-04-graph-scheduler.md T-E04-F01-025/026).
  // Stays closed at every entrypoint, same as `production_operation`, until
  // that worker exists — opening it before then would let the agent tool
  // create rows no worker will ever pick up (the exact silent-hang shape
  // workerCoverage.test.ts guards against).
  native_av_generation: {
    type: "native_av_generation",
    modelKind: "video",
    stage: "video",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Native audio+video generation has no execution worker in this build yet — the graph reconciler and H3/Seedance dispatch wiring (T-E04-F01-025/026) is still pending.",
    noWorker: true,
  },
  video_lipsync: {
    type: "video_lipsync",
    modelKind: "video",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  video_composite: {
    type: "video_composite",
    modelKind: null,
    stage: "video",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  delivery_gate_check: {
    type: "delivery_gate_check",
    modelKind: null,
    stage: "delivery",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  voice_binding: {
    type: "voice_binding",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  tts_generation: {
    type: "tts_generation",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  export: {
    type: "export",
    modelKind: null,
    stage: "delivery",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Export is not available in this build yet; use the video tracks workspace until delivery export is wired.",
  },
  // --- Scenario-specific task types (Phase 1.2) ---
  //
  // These are declared enum members with NO worker registered in
  // `registerWorkers`. The task center only dispatches types it has a worker
  // for, so a row of one of these types would sit "pending" forever — never
  // dispatched, never failed, never timed out. They stay `disabled` until a
  // worker exists, so the failure is a clear rejection at the entrypoint
  // instead of a silent hang. The worker/capability tripwire test
  // (`workerCoverage.test.ts`) fails if a type is opened up without a worker.
  // video_course scenario
  lesson_plan_generation: {
    type: "lesson_plan_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  slide_generation: {
    type: "slide_generation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  avatar_generation: {
    type: "avatar_generation",
    modelKind: null,
    stage: "asset",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // ad_series scenario
  concept_generation: {
    type: "concept_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  variant_generation: {
    type: "variant_generation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // game_video scenario
  level_generation: {
    type: "level_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  gameplay_capture: {
    type: "gameplay_capture",
    modelKind: null,
    stage: "video",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  branch_design_generation: {
    type: "branch_design_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  branch_assembly: {
    type: "branch_assembly",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // --- Unified production runs (contracts.md RUN) ---
  //
  // Every enqueued unit of a ProductionRun operation travels as this task
  // type: reconcile freezes an operation intent into TaskCenter, the
  // production run worker executes it and reports back. Its designated
  // entrypoint is `worker_internal` — runs create operations server-side,
  // never from a page route or the agent tool. It stays fully closed until
  // the production run coordinator actually registers its worker (E-06);
  // opening it requires that real worker evidence, not an availability flip.
  production_operation: {
    type: "production_operation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Production run operations have no registered worker in this build yet. The worker_internal entrypoint opens when the production run coordinator is wired.",
    noWorker: true,
  },
} as const satisfies Record<TaskType, TaskCapability>;

/**
 * Task types declared in the enum whose real worker has not been built. The
 * workers module registers throwing placeholders for these, so a row that
 * somehow reaches the queue fails with a readable error instead of hanging.
 */
export const SCENARIO_TASK_TYPES_WITHOUT_WORKER = allTaskCapabilities()
  .filter((capability) => capability.availability === "disabled" && capability.noWorker === true)
  .map((capability) => capability.type);

export function taskCapability(type: TaskType): TaskCapability {
  return TASK_CAPABILITIES[type];
}

export function modelKindForTask(input: {
  type: string;
  relatedObjectKind?: string | null;
}): ModelKind | null {
  const parsed = TaskTypeSchema.safeParse(input.type);
  if (!parsed.success) return null;
  if (parsed.data === "prompt_generation" && input.relatedObjectKind === "video_track") {
    return "video";
  }
  return taskCapability(parsed.data).modelKind;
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
