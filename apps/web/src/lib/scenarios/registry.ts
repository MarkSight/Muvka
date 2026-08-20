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
      "review_note",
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
      node(
        "novel_input",
        "input",
        "Novel input",
        [],
        ["novel", "chapter"],
        ["generate_text", "edit"],
      ),
      node(
        "event_extract",
        "generate",
        "Event extraction",
        ["chapter"],
        ["chapter_event"],
        ["generate_text"],
      ),
      node(
        "series_plan",
        "generate",
        "Series planning",
        ["chapter_event"],
        ["script_workspace"],
        ["generate_text"],
      ),
      node(
        "script_adapt",
        "generate",
        "Script adaptation",
        ["script_workspace", "chapter_event"],
        ["script_episode"],
        ["generate_text"],
      ),
      node(
        "production_plan",
        "generate",
        "Production plan",
        ["script_episode"],
        ["production_workspace"],
        ["generate_text"],
      ),
      node(
        "asset_design",
        "generate",
        "Asset design",
        ["production_workspace", "script_episode"],
        ["asset", "derived_asset"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "storyboard_plan",
        "generate",
        "Storyboard",
        ["script_episode", "production_workspace", "asset"],
        ["storyboard"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "storyboard_video",
        "generate",
        "Storyboard to video",
        ["storyboard", "asset"],
        ["video_track"],
        ["generate_prompt", "generate_media"],
      ),
      node(
        "delivery_review",
        "review",
        "Delivery review",
        ["video_track"],
        ["delivery_asset", "review_note"],
        ["review", "approve"],
        "comic_delivery_review",
      ),
    ],
    edges: [
      { from: "novel_input", to: "event_extract" },
      { from: "event_extract", to: "series_plan" },
      { from: "series_plan", to: "script_adapt" },
      { from: "script_adapt", to: "production_plan" },
      { from: "production_plan", to: "asset_design" },
      { from: "production_plan", to: "storyboard_plan" },
      { from: "asset_design", to: "storyboard_plan" },
      { from: "storyboard_plan", to: "storyboard_video" },
      { from: "storyboard_video", to: "delivery_review" },
    ],
  },
  capabilityBindings: [
    binding(
      "novel_input",
      ["workflow_skill"],
      ["story_bible_generation", "chapter_outline_generation", "chapter_writing"],
      ["text"],
    ),
    binding("event_extract", ["workflow_skill"], ["chapter_event_extraction"], ["text"]),
    binding("series_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding(
      "script_adapt",
      ["workflow_skill", "genre_pack"],
      ["creative_document_generation"],
      ["text"],
    ),
    binding(
      "production_plan",
      ["workflow_skill", "style_pack"],
      ["creative_document_generation", "asset_extraction"],
      ["text"],
    ),
    binding(
      "asset_design",
      ["workflow_skill", "style_pack"],
      [
        "creative_document_generation",
        "prompt_generation",
        "asset_image_generation",
        "derived_asset_generation",
        "image_flow_generation",
      ],
      ["text", "image"],
    ),
    binding(
      "storyboard_plan",
      ["workflow_skill", "general_technique", "style_pack"],
      [
        "creative_document_generation",
        "prompt_generation",
        "storyboard_image_generation",
        "tts_generation",
        "voice_binding",
      ],
      ["text", "image", "tts"],
    ),
    binding(
      "storyboard_video",
      ["general_technique", "style_pack"],
      ["prompt_generation", "video_prompt_generation", "video_generation"],
      ["text", "image", "video"],
    ),
    binding("delivery_review", [], ["export"], []),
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
 * Brief-sourced scenarios — everything comic_drama does except the novel front
 * end. Their seed is the project brief (`projects.intro`, see
 * `scenarioSourceKind`), and from the planning document onward they run the
 * *same* entity chain the comic pipeline runs: script workspaces → script
 * episodes → per-episode production workspaces → assets/derived assets →
 * storyboards → video tracks.
 *
 * That reuse is deliberate and is what makes these scenarios usable at all:
 * every generation, task, streaming and canvas path already speaks those
 * entities. Only the node *labels* and the workflow skills differ per domain —
 * a lesson, an ad spot and a gameplay beat are each one script episode. The
 * domain-specific object ids in the capability catalog (lesson, slide, product,
 * game_level …) stay reserved for a future slice that gives them their own
 * tables; a template must not reference objects no table can produce, or its
 * nodes render as permanently empty.
 */
function briefSourcedScenario(input: {
  id: string;
  name: string;
  description: string;
  icon: string;
  labels: {
    briefInput: string;
    plan: string;
    unit: string;
    production: string;
    assets: string;
    storyboard: string;
    video: string;
    review: string;
  };
  /** Extra catalog objects this domain delivers beyond the shared chain. */
  extraObjects?: string[];
  extraRelations?: ScenarioObjectGraph["relations"];
  /** Nodes that may run concurrently with their siblings (Fork/Join). */
  parallelNodeIds?: string[];
  /** Conditional edges, keyed `from->to`; the edge is otherwise unconditional. */
  edgeConditions?: Record<string, ScenarioStageGraph["edges"][number]["condition"]>;
  /**
   * A published delivery review must emit human-review evidence. The historical
   * game_video configuration overrides this to preserve its frozen shape.
   */
  deliveryReviewOutputObjects?: string[];
}): ScenarioConfigInput {
  const gateId = `${input.id}_delivery_review`;
  const deliveryReviewOutputObjects = input.deliveryReviewOutputObjects ?? [
    "delivery_asset",
    "review_note",
  ];
  const parallel = new Set(input.parallelNodeIds ?? []);
  const isParallel = (nodeId: string) => parallel.has(nodeId);
  const edge = (from: string, to: string): ScenarioStageGraph["edges"][number] => ({
    from,
    to,
    condition: input.edgeConditions?.[`${from}->${to}`] ?? null,
  });
  return {
    id: input.id,
    name: input.name,
    description: input.description,
    icon: input.icon,
    published: true,
    entryStageId: "script",
    stages: [
      { id: "agent", panel: false },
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
        ...deliveryReviewOutputObjects,
        ...(input.extraObjects ?? []),
      ],
      relations: [
        { from: "project", to: "script_workspace", type: "owns" },
        { from: "script_workspace", to: "script_episode", type: "renders_to" },
        { from: "script_episode", to: "production_workspace", type: "owns" },
        { from: "production_workspace", to: "asset", type: "references" },
        { from: "asset", to: "derived_asset", type: "derives_from" },
        { from: "script_episode", to: "storyboard", type: "owns" },
        { from: "storyboard", to: "video_track", type: "renders_to" },
        { from: "audio_binding", to: "video_track", type: "references" },
        { from: "video_track", to: "delivery_asset", type: "renders_to" },
        ...(input.extraRelations ?? []),
      ],
    },
    stageGraph: {
      nodes: [
        node("brief_input", "input", input.labels.briefInput, [], ["project"], ["edit"]),
        node(
          "series_plan",
          "generate",
          input.labels.plan,
          ["project"],
          ["script_workspace"],
          ["generate_text"],
        ),
        node(
          "script_adapt",
          "generate",
          input.labels.unit,
          ["script_workspace"],
          ["script_episode"],
          ["generate_text"],
        ),
        node(
          "production_plan",
          "generate",
          input.labels.production,
          ["script_episode"],
          ["production_workspace"],
          ["generate_text"],
        ),
        node(
          "asset_design",
          "generate",
          input.labels.assets,
          ["production_workspace", "script_episode"],
          ["asset", "derived_asset"],
          ["generate_text", "generate_prompt", "generate_media"],
        ),
        node(
          "storyboard_plan",
          "generate",
          input.labels.storyboard,
          ["script_episode", "production_workspace", "asset"],
          ["storyboard"],
          ["generate_text", "generate_prompt", "generate_media"],
        ),
        node(
          "storyboard_video",
          "generate",
          input.labels.video,
          ["storyboard", "asset"],
          ["video_track"],
          ["generate_prompt", "generate_media"],
          null,
          isParallel("storyboard_video"),
        ),
        node(
          "delivery_review",
          "review",
          input.labels.review,
          ["video_track"],
          deliveryReviewOutputObjects,
          ["review", "approve"],
          gateId,
        ),
      ],
      edges: [
        edge("brief_input", "series_plan"),
        edge("series_plan", "script_adapt"),
        edge("script_adapt", "production_plan"),
        edge("production_plan", "asset_design"),
        edge("production_plan", "storyboard_plan"),
        edge("asset_design", "storyboard_plan"),
        edge("storyboard_plan", "storyboard_video"),
        edge("storyboard_video", "delivery_review"),
      ],
    },
    capabilityBindings: [
      binding("series_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
      binding("script_adapt", ["workflow_skill"], ["creative_document_generation"], ["text"]),
      binding(
        "production_plan",
        ["workflow_skill", "style_pack"],
        ["creative_document_generation", "asset_extraction"],
        ["text"],
      ),
      binding(
        "asset_design",
        ["workflow_skill", "style_pack"],
        [
          "creative_document_generation",
          "prompt_generation",
          "asset_image_generation",
          "derived_asset_generation",
          "image_flow_generation",
        ],
        ["text", "image"],
      ),
      binding(
        "storyboard_plan",
        ["workflow_skill", "general_technique", "style_pack"],
        [
          "creative_document_generation",
          "prompt_generation",
          "storyboard_image_generation",
          "tts_generation",
          "voice_binding",
        ],
        ["text", "image", "tts"],
      ),
      binding(
        "storyboard_video",
        ["general_technique", "style_pack"],
        ["prompt_generation", "video_prompt_generation", "video_generation"],
        ["text", "image", "video"],
      ),
      binding("delivery_review", [], ["export"], []),
    ],
    reviewGates: [
      {
        id: gateId,
        label: input.labels.review,
        objectIds: ["script_episode", "storyboard", "video_track"],
        requiredBefore: ["delivery_asset"],
      },
    ],
  };
}

const VIDEO_COURSE = briefSourcedScenario({
  id: "video_course",
  name: "Video course",
  description: "Brief → outline → lessons → slides → video",
  icon: "graduation-cap",
  labels: {
    briefInput: "Course brief",
    plan: "Course outline",
    unit: "Lesson script",
    production: "Lesson shooting plan",
    assets: "Course assets",
    storyboard: "Slide board",
    video: "Lesson video",
    review: "Course delivery review",
  },
});

/**
 * Ad series — full independent commercial advertising pipeline.
 *
 * Unlike the other brief-sourced scenarios, ad_series has its own dedicated
 * nodes for product intake, selling-point extraction, campaign concept
 * generation, multi-channel variant planning/rendering, and delivery export.
 * It still reuses the shared DB tables (script_episode, production_workspace,
 * storyboard, video_track) but wires them through ad-specific workflow nodes.
 */
const AD_SERIES: ScenarioConfigInput = {
  id: "ad_series",
  name: "Ad series",
  description: "Brief → product → concept → spots → variants → video → delivery",
  icon: "megaphone",
  published: true,
  entryStageId: "script",
  stages: [
    { id: "agent", panel: false },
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
      "product",
      "selling_point",
      "campaign_concept",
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
      "channel_variant",
      "delivery_asset",
      "delivery_variant",
      "review_note",
    ],
    relations: [
      { from: "project", to: "product", type: "owns" },
      { from: "product", to: "selling_point", type: "derives_from" },
      { from: "selling_point", to: "campaign_concept", type: "derives_from" },
      { from: "campaign_concept", to: "script_episode", type: "renders_to" },
      { from: "campaign_concept", to: "channel_variant", type: "renders_to" },
      { from: "script_episode", to: "production_workspace", type: "owns" },
      { from: "production_workspace", to: "asset", type: "references" },
      { from: "asset", to: "derived_asset", type: "derives_from" },
      { from: "script_episode", to: "storyboard", type: "owns" },
      { from: "storyboard", to: "video_track", type: "renders_to" },
      { from: "audio_binding", to: "video_track", type: "references" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
      { from: "video_track", to: "delivery_variant", type: "renders_to" },
      { from: "channel_variant", to: "delivery_variant", type: "references" },
    ],
  },
  stageGraph: {
    nodes: [
      node("brief_input", "input", "Campaign brief", [], ["project"], ["edit"]),
      node("product_intake", "input", "Product intake", ["project"], ["product"], ["edit"]),
      node(
        "selling_point_extract",
        "generate",
        "Selling point extraction",
        ["product"],
        ["selling_point"],
        ["generate_text"],
      ),
      node(
        "campaign_concept",
        "generate",
        "Campaign concept",
        ["selling_point", "product"],
        ["campaign_concept"],
        ["generate_text", "generate_prompt"],
      ),
      node(
        "spot_script",
        "generate",
        "Spot script",
        ["campaign_concept"],
        ["script_episode"],
        ["generate_text"],
      ),
      node(
        "channel_variant_plan",
        "generate",
        "Channel variant plan",
        ["campaign_concept"],
        ["channel_variant"],
        ["generate_text"],
      ),
      node(
        "production_plan",
        "generate",
        "Spot production plan",
        ["script_episode", "channel_variant"],
        ["production_workspace"],
        ["generate_text"],
      ),
      node(
        "asset_design",
        "generate",
        "Product and cast assets",
        ["production_workspace", "product"],
        ["asset", "derived_asset"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "storyboard_plan",
        "generate",
        "Spot storyboard",
        ["script_episode", "production_workspace", "asset"],
        ["storyboard"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "spot_video",
        "generate",
        "Spot video",
        ["storyboard", "asset"],
        ["video_track"],
        ["generate_prompt", "generate_media"],
        null,
        true,
      ),
      node(
        "channel_variant_render",
        "generate",
        "Channel variant render",
        ["video_track", "channel_variant"],
        ["delivery_variant"],
        ["generate_media"],
        null,
        true,
      ),
      node(
        "delivery_review",
        "review",
        "Campaign delivery review",
        ["video_track", "delivery_variant"],
        ["delivery_asset", "review_note"],
        ["review", "approve"],
        "ad_series_delivery_review",
      ),
    ],
    edges: [
      { from: "brief_input", to: "product_intake", condition: null },
      { from: "product_intake", to: "selling_point_extract", condition: null },
      { from: "selling_point_extract", to: "campaign_concept", condition: null },
      { from: "campaign_concept", to: "spot_script", condition: null },
      { from: "campaign_concept", to: "channel_variant_plan", condition: null },
      { from: "spot_script", to: "production_plan", condition: null },
      { from: "channel_variant_plan", to: "production_plan", condition: null },
      { from: "production_plan", to: "asset_design", condition: null },
      { from: "production_plan", to: "storyboard_plan", condition: null },
      { from: "asset_design", to: "storyboard_plan", condition: null },
      { from: "storyboard_plan", to: "spot_video", condition: null },
      {
        from: "spot_video",
        to: "channel_variant_render",
        condition: { field: "multi_channel", operator: "eq", value: true },
      },
      {
        from: "spot_video",
        to: "delivery_review",
        condition: { field: "multi_channel", operator: "neq", value: true },
      },
      { from: "channel_variant_render", to: "delivery_review", condition: null },
    ],
  },
  capabilityBindings: [
    binding("product_intake", [], [], []),
    binding(
      "selling_point_extract",
      ["workflow_skill"],
      ["creative_document_generation"],
      ["text"],
    ),
    binding(
      "campaign_concept",
      ["workflow_skill", "style_pack"],
      ["creative_document_generation", "prompt_generation"],
      ["text", "image"],
    ),
    binding("spot_script", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding("channel_variant_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding(
      "production_plan",
      ["workflow_skill", "style_pack"],
      ["creative_document_generation", "asset_extraction"],
      ["text"],
    ),
    binding(
      "asset_design",
      ["workflow_skill", "style_pack"],
      [
        "prompt_generation",
        "asset_image_generation",
        "derived_asset_generation",
        "image_flow_generation",
      ],
      ["text", "image"],
    ),
    binding(
      "storyboard_plan",
      ["workflow_skill", "general_technique", "style_pack"],
      ["prompt_generation", "storyboard_image_generation", "tts_generation", "voice_binding"],
      ["text", "image", "tts"],
    ),
    binding(
      "spot_video",
      ["general_technique", "style_pack"],
      ["video_prompt_generation", "video_generation"],
      ["text", "image", "video"],
    ),
    binding("channel_variant_render", ["general_technique"], ["video_generation"], ["video"]),
    binding("delivery_review", [], ["export"], []),
  ],
  reviewGates: [
    {
      id: "ad_series_delivery_review",
      label: "Campaign delivery review",
      objectIds: ["video_track", "delivery_variant", "delivery_asset"],
      requiredBefore: ["delivery_asset"],
      approvers: [{ role: "creative_director", required: true }],
      timeoutHours: 48,
      autoApproveOnTimeout: false,
      conditions: [],
    },
  ],
  parameters: [
    { key: "budget_tier", type: "number", default: 2, label: "Budget tier (1-3)" },
    { key: "multi_channel", type: "boolean", default: true, label: "Multi-channel delivery" },
    {
      key: "target_platform",
      type: "enum",
      default: "douyin",
      options: ["douyin", "xiaohongshu", "wechat", "bilibili", "youtube", "tv"],
      label: "Primary platform",
    },
  ],
  requiredProviders: ["text", "image", "video", "tts"],
};

const GAME_VIDEO = briefSourcedScenario({
  id: "game_video",
  name: "Game video",
  description: "Brief → world blueprint → beats → shots → video",
  icon: "gamepad-2",
  labels: {
    briefInput: "Game brief",
    plan: "World and content blueprint",
    unit: "Gameplay beat script",
    production: "Beat shooting plan",
    assets: "World and character assets",
    storyboard: "Beat storyboard",
    video: "Gameplay video",
    review: "Game video delivery review",
  },
  // Fork/Join (upstream Phase 2): gameplay clips render concurrently.
  parallelNodeIds: ["storyboard_video"],
  // Keep the historical, unpublished scenario byte-for-byte compatible.
  deliveryReviewOutputObjects: ["delivery_asset"],
});

// The historical game-video template remains resolvable for existing projects;
// its creation entry is closed independently below.
GAME_VIDEO.published = false;

/**
 * Independent game promotion scenario. `game_video` is the frozen historical
 * brief template; this graph owns the new promotion workflow and never shares
 * its scenario nodes or skill routing with that legacy scenario.
 */
const GAME_PROMO: ScenarioConfigInput = {
  id: "game_promo",
  name: "Game promotion",
  description: "World bible → promotion strategy → clips → delivery",
  icon: "megaphone",
  published: true,
  entryStageId: "script",
  stages: [
    { id: "script", panel: true },
    { id: "assets", panel: false },
    { id: "canvas", panel: true },
    { id: "production", panel: true },
    { id: "promo_batch", panel: false },
    { id: "delivery", panel: false },
  ],
  skills: [],
  rolePrompt: null,
  objectGraph: {
    objects: [
      "project",
      "script_workspace",
      "script_episode",
      "clip_plan",
      "production_workspace",
      "asset",
      "derived_asset",
      "storyboard",
      "video_track",
      "audio_binding",
      "media_candidate",
      "task",
      "delivery_asset",
      "review_note",
      "delivery_variant",
    ],
    relations: [
      { from: "project", to: "script_workspace", type: "owns" },
      { from: "script_workspace", to: "clip_plan", type: "owns" },
      { from: "clip_plan", to: "script_episode", type: "renders_to" },
      { from: "script_episode", to: "production_workspace", type: "owns" },
      { from: "production_workspace", to: "asset", type: "references" },
      { from: "asset", to: "derived_asset", type: "derives_from" },
      { from: "script_episode", to: "storyboard", type: "owns" },
      { from: "storyboard", to: "video_track", type: "renders_to" },
      { from: "audio_binding", to: "video_track", type: "references" },
      { from: "video_track", to: "delivery_asset", type: "renders_to" },
      { from: "video_track", to: "delivery_variant", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      node("brief_input", "input", "Game promotion brief", [], ["project"], ["edit"]),
      node(
        "world_bible",
        "generate",
        "World bible",
        ["project"],
        ["script_workspace"],
        ["generate_text"],
      ),
      node(
        "promo_strategy",
        "generate",
        "Promotion strategy",
        ["script_workspace"],
        ["script_workspace"],
        ["generate_text"],
      ),
      node(
        "clip_plan",
        "generate",
        "Clip plan",
        ["script_workspace"],
        ["clip_plan"],
        ["generate_text", "edit"],
      ),
      node(
        "clip_script",
        "generate",
        "Clip script",
        ["clip_plan"],
        ["script_episode"],
        ["generate_text"],
      ),
      node(
        "production_plan",
        "generate",
        "Clip production plan",
        ["script_episode"],
        ["production_workspace"],
        ["generate_text"],
      ),
      node(
        "asset_design",
        "generate",
        "Gameplay and cast assets",
        ["production_workspace", "script_episode"],
        ["asset", "derived_asset"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "storyboard_plan",
        "generate",
        "Clip storyboard",
        ["script_episode", "production_workspace", "asset"],
        ["storyboard"],
        ["generate_text", "generate_prompt", "generate_media"],
      ),
      node(
        "clip_video",
        "generate",
        "Clip video",
        ["storyboard", "asset"],
        ["video_track"],
        ["generate_prompt", "generate_media"],
        null,
        true,
      ),
      node(
        "delivery_review",
        "review",
        "Promotion delivery review",
        ["video_track"],
        ["delivery_asset", "review_note"],
        ["review", "approve"],
        "game_promo_delivery_review",
      ),
    ],
    edges: [
      { from: "brief_input", to: "world_bible", condition: null },
      { from: "world_bible", to: "promo_strategy", condition: null },
      { from: "promo_strategy", to: "clip_plan", condition: null },
      { from: "clip_plan", to: "clip_script", condition: null },
      { from: "clip_script", to: "production_plan", condition: null },
      { from: "production_plan", to: "asset_design", condition: null },
      { from: "production_plan", to: "storyboard_plan", condition: null },
      { from: "asset_design", to: "storyboard_plan", condition: null },
      { from: "storyboard_plan", to: "clip_video", condition: null },
      { from: "clip_video", to: "delivery_review", condition: null },
    ],
  },
  capabilityBindings: [
    binding("brief_input", [], [], []),
    binding("world_bible", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding("promo_strategy", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding("clip_plan", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding("clip_script", ["workflow_skill"], ["creative_document_generation"], ["text"]),
    binding(
      "production_plan",
      ["workflow_skill"],
      ["creative_document_generation", "asset_extraction"],
      ["text"],
    ),
    binding(
      "asset_design",
      ["workflow_skill", "style_pack"],
      [
        "creative_document_generation",
        "prompt_generation",
        "asset_image_generation",
        "derived_asset_generation",
        "image_flow_generation",
      ],
      ["text", "image"],
    ),
    binding(
      "storyboard_plan",
      ["workflow_skill", "general_technique", "style_pack"],
      ["creative_document_generation", "prompt_generation", "storyboard_image_generation"],
      ["text", "image"],
    ),
    binding(
      "clip_video",
      ["general_technique", "style_pack"],
      ["prompt_generation", "video_prompt_generation", "video_generation"],
      ["text", "image", "video"],
    ),
    binding("delivery_review", [], ["export"], []),
  ],
  reviewGates: [
    {
      id: "game_promo_delivery_review",
      label: "Promotion delivery review",
      objectIds: ["clip_plan", "script_episode", "storyboard", "video_track"],
      requiredBefore: ["delivery_asset"],
    },
  ],
  requiredProviders: ["text", "image", "video"],
};

export const BUILTIN_SCENARIOS: ScenarioConfigInput[] = [
  COMIC_DRAMA,
  VIDEO_COURSE,
  AD_SERIES,
  GAME_VIDEO,
  GAME_PROMO,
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
