/**
 * Scenario registry — builtin scenario configurations plus the pure
 * composition that turns a ScenarioConfig into a renderable Scenario.
 *
 * Ownership split:
 * - Stage capability metadata (label/icon/countKey) lives ONLY in catalog.ts.
 * - Builtin scenario compositions (factory defaults) live here.
 * - Admin overrides/custom scenarios live in the scenario_configs table and
 *   shadow builtins by id; merging happens in the server resolver
 *   (@/lib/server/scenarios), never here.
 *
 * Design contract: the builtin `comic_drama` composition must reproduce the
 * original fixed behavior exactly — same nav order, same docked-panel stages,
 * `/novel` entry, no rolePrompt override and no skill filter (so the frozen
 * agent prompt stays byte-for-byte identical and the prefix cache is
 * untouched).
 *
 * This module is intentionally free of React/Node imports so it can be used
 * from both client components (nav, picker fallback) and server code.
 */

import type {
  ScenarioCapabilityBinding,
  ScenarioConfig,
  ScenarioConfigInput,
  ScenarioObjectGraph,
  ScenarioReviewGate,
  ScenarioStageGraph,
} from "@markartland/shared";
import { ScenarioConfigSchema } from "@markartland/shared";
import { type OverviewCountKey, STAGE_CAPABILITIES, findStageCapability } from "./catalog";

export type { OverviewCountKey };

export interface ScenarioStage {
  /** Route segment under /p/[projectId]/ — e.g. "novel". */
  id: string;
  /** Key into the i18n dictionary for the nav label. */
  labelKey: string;
  /** Lucide icon name; mapped to a component in the UI layer. */
  icon: string;
  /** Whether the docked AgentChatPanel appears on this stage. */
  panel: boolean;
  /** Optional: a content count from /overview that marks this stage "started". */
  countKey?: OverviewCountKey;
}

/** A composed, renderable scenario (config × capability catalog). */
export interface Scenario {
  /** Matches projects.projectType. */
  id: string;
  /** Plain display name; builtin non-overridden scenarios prefer `nameKey`. */
  name: string;
  description: string;
  /** i18n keys — present only for builtin scenarios without an admin override. */
  nameKey?: string;
  descriptionKey?: string;
  /** Lucide icon name for the scenario picker. */
  icon: string;
  /** Derived: has at least one composed stage, so projects can be created. */
  available: boolean;
  /** Landing stage after project creation / card click. */
  entryStageId: string;
  stages: ScenarioStage[];
  /** Skill names injected for this scenario's agent; empty = all enabled skills. */
  skills: string[];
  /** Optional agent role prompt override (server-side); null = engine default. */
  rolePrompt: string | null;
  objectGraph: ScenarioObjectGraph;
  stageGraph: ScenarioStageGraph;
  capabilityBindings: ScenarioCapabilityBinding[];
  reviewGates: ScenarioReviewGate[];
}

export const DEFAULT_SCENARIO_ID = "comic_drama";

/** Entry used when even the comic_drama fallback has to answer (D10). */
export const DEFAULT_ENTRY_STAGE_ID = "novel";

/** The current, fully-built workflow: novel → script → production → video. */
const COMIC_DRAMA: ScenarioConfigInput = {
  id: "comic_drama",
  name: "Comic drama",
  description: "Novel → script → production → video",
  icon: "clapperboard",
  published: true,
  entryStageId: "novel",
  stages: [
    // Agent leads the nav — it's the scenario console that guides everything.
    { id: "agent", panel: false },
    { id: "novel", panel: true },
    { id: "script", panel: true },
    { id: "production", panel: true },
    { id: "canvas", panel: false },
    { id: "tasks", panel: false },
    { id: "skills", panel: false },
    { id: "assets", panel: false },
  ],
  skills: [],
  rolePrompt: null,
  objectGraph: {
    objects: [
      "project",
      "novel",
      "chapter",
      "chapter_event",
      "script_workspace",
      "script_episode",
      "production_workspace",
      "asset",
      "derived_asset",
      "storyboard",
      "video_track",
      "audio_binding",
      "media_candidate",
      "task",
      "delivery_asset",
    ],
    relations: [
      { from: "project", to: "novel", type: "owns" },
      { from: "novel", to: "chapter", type: "owns" },
      { from: "chapter", to: "chapter_event", type: "owns" },
      { from: "chapter_event", to: "script_episode", type: "renders_to" },
      { from: "script_episode", to: "production_workspace", type: "owns" },
      { from: "production_workspace", to: "asset", type: "references" },
      { from: "asset", to: "derived_asset", type: "derives_from" },
      { from: "script_episode", to: "storyboard", type: "owns" },
      { from: "storyboard", to: "video_track", type: "renders_to" },
      { from: "audio_binding", to: "video_track", type: "references" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      node("novel_input", "input", "Novel input", [], ["novel"], ["edit"]),
      node(
        "event_extract",
        "generate",
        "Event extraction",
        ["chapter"],
        ["chapter_event"],
        ["generate_text"],
      ),
      node(
        "script_adapt",
        "generate",
        "Script adaptation",
        ["chapter_event"],
        ["script_episode"],
        ["generate_text"],
      ),
      node(
        "production_plan",
        "generate",
        "Production plan",
        ["script_episode"],
        ["production_workspace", "asset"],
      ),
      node(
        "storyboard_video",
        "generate",
        "Storyboard to video",
        ["storyboard", "asset"],
        ["video_track"],
      ),
      node(
        "delivery_review",
        "review",
        "Delivery review",
        ["video_track"],
        ["delivery_asset"],
        ["review", "approve"],
        "comic_delivery_review",
      ),
    ],
    edges: [
      { from: "novel_input", to: "event_extract" },
      { from: "event_extract", to: "script_adapt" },
      { from: "script_adapt", to: "production_plan" },
      { from: "production_plan", to: "storyboard_video" },
      { from: "storyboard_video", to: "delivery_review" },
    ],
  },
  capabilityBindings: [
    binding("event_extract", ["workflow_skill"], ["chapter_event_extraction"], ["text"]),
    binding(
      "script_adapt",
      ["workflow_skill", "genre_pack"],
      ["creative_document_generation"],
      ["text"],
    ),
    binding(
      "production_plan",
      ["workflow_skill", "style_pack"],
      ["creative_document_generation"],
      ["text", "image"],
    ),
    binding(
      "storyboard_video",
      ["general_technique", "style_pack"],
      ["storyboard_image_generation", "video_generation"],
      ["image", "video"],
    ),
  ],
  reviewGates: [
    {
      id: "comic_delivery_review",
      label: "Delivery review",
      objectIds: ["video_track", "audio_binding", "delivery_asset"],
      requiredBefore: ["delivery_asset"],
    },
  ],
};

/**
 * Future scenarios are objectized templates with complete stage/object graphs,
 * but remain unpublished until their UI and dispatch paths are fully wired.
 * The creation gate is `published && available`, so these stay visible to
 * admins without opening the project-creation entry.
 */
const VIDEO_COURSE: ScenarioConfigInput = {
  id: "video_course",
  name: "Video course",
  description: "Outline → lessons → slides → video",
  icon: "graduation-cap",
  published: false,
  entryStageId: "agent",
  stages: [
    { id: "agent", panel: false },
    { id: "script", panel: true },
    { id: "production", panel: true },
    { id: "assets", panel: false },
    { id: "tasks", panel: false },
  ],
  skills: [],
  rolePrompt: null,
  objectGraph: {
    objects: [
      "project",
      "lesson",
      "slide",
      "instructor_avatar",
      "audio_binding",
      "video_track",
      "review_note",
      "delivery_asset",
      "task",
    ],
    relations: [
      { from: "project", to: "lesson", type: "owns" },
      { from: "lesson", to: "slide", type: "owns" },
      { from: "instructor_avatar", to: "video_track", type: "references" },
      { from: "audio_binding", to: "video_track", type: "references" },
      { from: "slide", to: "video_track", type: "renders_to" },
      { from: "review_note", to: "video_track", type: "reviews" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      node("course_outline", "input", "Course outline", [], ["lesson"], ["edit"]),
      node("lesson_plan", "generate", "Lesson plan", ["lesson"], ["slide"], ["generate_text"]),
      node(
        "avatar_audio",
        "generate",
        "Avatar and audio",
        ["lesson"],
        ["instructor_avatar", "audio_binding"],
      ),
      node(
        "lesson_video",
        "generate",
        "Lesson video",
        ["slide", "instructor_avatar"],
        ["video_track"],
      ),
      node(
        "course_review",
        "review",
        "Course review",
        ["video_track"],
        ["review_note"],
        ["review"],
        "course_review",
      ),
    ],
    edges: [
      { from: "course_outline", to: "lesson_plan" },
      { from: "lesson_plan", to: "avatar_audio" },
      { from: "avatar_audio", to: "lesson_video" },
      { from: "lesson_video", to: "course_review" },
    ],
  },
  capabilityBindings: [
    binding("lesson_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding(
      "avatar_audio",
      ["style_pack"],
      ["asset_image_generation", "tts_generation"],
      ["image", "tts"],
    ),
    binding("lesson_video", ["general_technique"], ["video_generation"], ["video"]),
  ],
  reviewGates: [
    {
      id: "course_review",
      label: "Course review",
      objectIds: ["lesson", "slide", "video_track"],
      requiredBefore: ["delivery_asset"],
    },
  ],
};

const AD_SERIES: ScenarioConfigInput = {
  id: "ad_series",
  name: "Ad series",
  description: "Brief → concepts → variants → video",
  icon: "megaphone",
  published: false,
  entryStageId: "agent",
  stages: [
    { id: "agent", panel: false },
    { id: "assets", panel: false },
    { id: "production", panel: true },
    { id: "canvas", panel: false },
    { id: "tasks", panel: false },
  ],
  skills: [],
  rolePrompt: null,
  objectGraph: {
    objects: [
      "project",
      "product",
      "selling_point",
      "campaign_concept",
      "channel_variant",
      "asset",
      "video_track",
      "review_note",
      "delivery_asset",
      "delivery_variant",
      "task",
    ],
    relations: [
      { from: "project", to: "product", type: "owns" },
      { from: "product", to: "selling_point", type: "owns" },
      { from: "selling_point", to: "campaign_concept", type: "renders_to" },
      { from: "product", to: "asset", type: "references" },
      { from: "campaign_concept", to: "channel_variant", type: "renders_to" },
      { from: "channel_variant", to: "video_track", type: "renders_to" },
      { from: "review_note", to: "channel_variant", type: "reviews" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
      { from: "delivery_asset", to: "delivery_variant", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      node("brief_input", "input", "Brief input", [], ["product", "selling_point"], ["edit"]),
      node(
        "concept_generate",
        "generate",
        "Concept generation",
        ["product", "selling_point"],
        ["campaign_concept"],
      ),
      node(
        "asset_variants",
        "generate",
        "Asset variants",
        ["campaign_concept"],
        ["asset", "channel_variant"],
      ),
      node("ad_video", "generate", "Ad video", ["channel_variant", "asset"], ["video_track"]),
      node(
        "ad_review",
        "review",
        "Ad review",
        ["channel_variant", "video_track"],
        ["review_note"],
        ["review", "approve"],
        "ad_review",
      ),
    ],
    edges: [
      {
        from: "brief_input",
        to: "concept_generate",
        condition: { field: "budget_tier", operator: "gt", value: 1 },
      },
      { from: "concept_generate", to: "asset_variants", condition: null },
      { from: "asset_variants", to: "ad_video", condition: null },
      { from: "ad_video", to: "ad_review", condition: null },
    ],
  },
  capabilityBindings: [
    binding(
      "concept_generate",
      ["workflow_skill", "genre_pack"],
      ["creative_document_generation"],
      ["text"],
    ),
    binding("asset_variants", ["style_pack"], ["asset_image_generation"], ["image"]),
    binding("ad_video", ["style_pack", "general_technique"], ["video_generation"], ["video"]),
  ],
  reviewGates: [
    {
      id: "ad_review",
      label: "Ad review",
      objectIds: ["campaign_concept", "channel_variant", "video_track"],
      requiredBefore: ["delivery_asset"],
    },
  ],
};

const GAME_VIDEO: ScenarioConfigInput = {
  id: "game_video",
  name: "Game video",
  description: "World → levels → gameplay beats → video",
  icon: "gamepad-2",
  published: false,
  entryStageId: "agent",
  stages: [
    { id: "agent", panel: false },
    { id: "assets", panel: false },
    { id: "canvas", panel: false },
    { id: "production", panel: true },
    { id: "tasks", panel: false },
  ],
  skills: [],
  rolePrompt: null,
  objectGraph: {
    objects: [
      "project",
      "game_world",
      "game_character",
      "game_level",
      "gameplay_beat",
      "asset",
      "video_track",
      "review_note",
      "delivery_asset",
      "task",
    ],
    relations: [
      { from: "project", to: "game_world", type: "owns" },
      { from: "game_world", to: "game_character", type: "owns" },
      { from: "game_world", to: "game_level", type: "owns" },
      { from: "game_level", to: "gameplay_beat", type: "owns" },
      { from: "game_character", to: "asset", type: "renders_to" },
      { from: "gameplay_beat", to: "video_track", type: "renders_to" },
      { from: "review_note", to: "video_track", type: "reviews" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      node("world_input", "input", "World input", [], ["game_world"], ["edit"]),
      node(
        "level_plan",
        "generate",
        "Level plan",
        ["game_world"],
        ["game_character", "game_level"],
      ),
      node("gameplay_plan", "generate", "Gameplay beats", ["game_level"], ["gameplay_beat"]),
      node("game_assets", "generate", "Game assets", ["game_character", "game_level"], ["asset"]),
      node(
        "game_video",
        "generate",
        "Gameplay video",
        ["gameplay_beat", "asset"],
        ["video_track"],
        [],
        null,
        true,
      ),
      node(
        "game_review",
        "review",
        "Game video review",
        ["video_track"],
        ["review_note"],
        ["review"],
        "game_review",
      ),
    ],
    edges: [
      { from: "world_input", to: "level_plan" },
      { from: "level_plan", to: "gameplay_plan" },
      { from: "level_plan", to: "game_assets" },
      { from: "gameplay_plan", to: "game_video" },
      { from: "game_assets", to: "game_video" },
      { from: "game_video", to: "game_review" },
    ],
  },
  capabilityBindings: [
    binding("level_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding("game_assets", ["style_pack"], ["asset_image_generation"], ["image"]),
    binding("game_video", ["general_technique"], ["video_generation"], ["video"]),
  ],
  reviewGates: [
    {
      id: "game_review",
      label: "Game video review",
      objectIds: ["game_level", "gameplay_beat", "video_track"],
      requiredBefore: ["delivery_asset"],
    },
  ],
};

export const BUILTIN_SCENARIOS: ScenarioConfigInput[] = [
  COMIC_DRAMA,
  VIDEO_COURSE,
  AD_SERIES,
  GAME_VIDEO,
];

export function findBuiltinScenario(
  id: string | null | undefined,
): ScenarioConfigInput | undefined {
  return BUILTIN_SCENARIOS.find((s) => s.id === id);
}

/**
 * Compose a config against the capability catalog. Stage ids that no longer
 * exist in the catalog are dropped (D5) so a stale stored row can never render
 * a route that doesn't exist.
 *
 * Accepts both ScenarioConfigInput (with optional defaulted fields) and
 * ScenarioConfig (fully resolved). Input configs are parsed through the
 * Zod schema to apply defaults.
 */
export function composeScenario(
  configInput: ScenarioConfigInput,
  options?: { builtinDisplay?: boolean },
): Scenario {
  // Parse through schema to apply defaults
  const config: ScenarioConfig = ScenarioConfigSchema.parse(configInput);
  const stages: ScenarioStage[] = [];
  for (const stage of config.stages) {
    const capability = findStageCapability(stage.id);
    if (!capability) continue;
    stages.push({
      id: capability.id,
      labelKey: capability.labelKey,
      icon: capability.icon,
      panel: stage.panel,
      countKey: capability.countKey,
    });
  }
  const entryStageId =
    config.entryStageId && stages.some((stage) => stage.id === config.entryStageId)
      ? config.entryStageId
      : (stages[0]?.id ?? DEFAULT_ENTRY_STAGE_ID);
  return {
    id: config.id,
    name: config.name,
    description: config.description,
    ...(options?.builtinDisplay
      ? { nameKey: `scenario_${config.id}`, descriptionKey: `scenario_${config.id}_desc` }
      : {}),
    icon: config.icon,
    available: stages.length > 0,
    entryStageId,
    stages,
    skills: config.skills,
    rolePrompt: config.rolePrompt ?? null,
    objectGraph: config.objectGraph,
    stageGraph: config.stageGraph,
    capabilityBindings: config.capabilityBindings,
    reviewGates: config.reviewGates,
  };
}

/**
 * Builtin-only resolution — the client-side fallback while the server-resolved
 * scenario is loading, and the base layer under DB overrides. Unknown ids fall
 * back to comic_drama, which keeps legacy projects working.
 */
export function getScenario(id: string | null | undefined): Scenario {
  const builtin = findBuiltinScenario(id) ?? COMIC_DRAMA;
  return composeScenario(builtin, { builtinDisplay: true });
}

export { STAGE_CAPABILITIES };

function node(
  id: string,
  type: ScenarioStageGraph["nodes"][number]["type"],
  label: string,
  inputObjects: string[],
  outputObjects: string[],
  actions: ScenarioStageGraph["nodes"][number]["actions"] = [],
  reviewGateId: string | null = null,
  parallel = false,
  when: Record<string, unknown> | null = null,
): ScenarioStageGraph["nodes"][number] {
  return { id, type, label, inputObjects, outputObjects, actions, reviewGateId, parallel, when };
}

function binding(
  nodeId: string,
  skillSlots: string[],
  taskTypes: string[],
  providerKinds: ScenarioCapabilityBinding["providerKinds"],
): ScenarioCapabilityBinding {
  return { nodeId, skillSlots, taskTypes, providerKinds };
}
