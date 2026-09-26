/**
 * 场景注册表：内置场景配置，以及把 `ScenarioConfig` 组合成可渲染 `Scenario` 的纯函数。
 *
 * 职责拆分：
 * - 阶段能力元数据（label/icon/countKey）只在 `catalog.ts` 里定义；
 * - 内置场景的出厂组合（工厂默认值）在本文件；
 * - 管理端覆盖与自定义场景存在 `scenario_configs` 表、按 id 覆盖内置场景，合并在服务端解析器
 *   （`@/lib/server/scenarios`）里做，不在本文件。
 *
 * 锁定契约：内置 `comic_drama` 组合必须逐字复现改造前的固定行为——同一套导航顺序、同一组停靠面板阶段、
 * `/novel` 入口、不覆盖 rolePrompt、不加技能过滤（这样冻结的 agent 系统提示保持逐字节一致，前缀缓存也不受
 * 影响）。`docs/designs/2026-08-12-工作流引导与续接定位.md` 据此要求不得用新首页替代这个入口，只能补充、
 * 不得弱化。
 * 不变量：本文件不引 React/Node 模块，客户端组件（导航、picker 兜底）与服务端代码都能用；
 * `registry.test.ts` 按逐字段对比锁定 `comic_drama` 的阶段列表。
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

/** 组合后的一个导航阶段：能力元数据来自目录，`panel` 来自场景配置。 */
export interface ScenarioStage {
  /** /p/[projectId]/ 下的路由段，如 "novel"。 */
  id: string;
  /** 导航文案的 i18n 字典键。 */
  labelKey: string;
  /** lucide 图标名；由 UI 层映射成组件。 */
  icon: string;
  /** 这个阶段上是否显示停靠的 Agent 对话面板。 */
  panel: boolean;
  /** 可选：用 `/overview` 的哪个计数判断这个阶段「已开始」。 */
  countKey?: OverviewCountKey;
}

/** 组合完成、可直接渲染的场景（配置 × 能力目录）。 */
export interface Scenario {
  /** 与 `projects.projectType` 对应。 */
  id: string;
  /** 纯文本展示名；内置且未被覆盖的场景优先用 `nameKey`。 */
  name: string;
  description: string;
  /** i18n 键，只在「内置且无管理端覆盖」时存在。 */
  nameKey?: string;
  descriptionKey?: string;
  /** 场景选择器用的 lucide 图标名。 */
  icon: string;
  /** 派生：至少有一个组合出来的阶段，才允许用这个场景建项目。 */
  available: boolean;
  /** 建项目后与点卡片时的落地阶段。 */
  entryStageId: string;
  stages: ScenarioStage[];
  /** 注入给该场景 agent 的技能名；空数组表示用全部启用的技能。 */
  skills: string[];
  /** 可选的 agent 角色提示词覆盖（服务端用）；null 表示用引擎默认。 */
  rolePrompt: string | null;
  objectGraph: ScenarioObjectGraph;
  stageGraph: ScenarioStageGraph;
  capabilityBindings: ScenarioCapabilityBinding[];
  reviewGates: ScenarioReviewGate[];
}

/** 找不到指定场景时的兜底场景 id，也是漫剧这条主流程的 id。 */
export const DEFAULT_SCENARIO_ID = "comic_drama";

/** 连 comic_drama 兜底都答不上来时的入口（D10）。 */
export const DEFAULT_ENTRY_STAGE_ID = "novel";

/** 当前完整可用的工作流：novel → script → production → video。 */
const COMIC_DRAMA: ScenarioConfigInput = {
  id: "comic_drama",
  name: "Comic drama",
  description: "Novel → script → production → video",
  icon: "clapperboard",
  published: true,
  entryStageId: "novel",
  stages: [
    // Agent 排在导航首位——它才是引导整个流程的场景控制台。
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
 * brief 型场景：comic_drama 那一套去掉小说前端后的工厂。它们的起点是项目简介
 * （`projects.intro`，见 `scenarioSourceKind`），从规划文档往后跑的是与漫剧完全相同的实体链：
 * 剧本工作区 → 分集剧本 → 每集的生产工作区 → 资产/派生资产 → 分镜 → 视频轨。
 *
 * 这份复用是刻意的，也是这些场景能跑起来的原因：生成、任务、流式与画布各条路径都只认这些实体。
 * 域与域的差别只体现在节点标签与工作流技能上——一节课、一条广告片与一个游戏桥段各自都是一个分集剧本。
 * 能力目录里那些领域专有对象 id（lesson、slide、product、game_level 等）留给将来给它们建表的切片；
 * 模板不得引用没有任何表能产出的对象，否则那些节点会永远渲染成空的。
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
  /** 本域在共享实体链之外额外交付的目录对象。 */
  extraObjects?: string[];
  extraRelations?: ScenarioObjectGraph["relations"];
  /**
   * 允许与兄弟节点并发的节点（Fork/Join）。
   *
   * `parallel` 的实际语义在 `packages/shared/src/workflowEngine.ts` 的 `resolveActiveNodes`：该节点是
   * 汇合点，要等全部可通行入边都激活才点亮。当前标了并发的节点入边都只有一条，此时「全部」与「任一」等价，
   * 所以这个标记眼下不改变激活结果（是否有意如此未核实）。
   */
  parallelNodeIds?: string[];
  /** 条件边，键是 `from->to`；没给键的边是无条件边。 */
  edgeConditions?: Record<string, ScenarioStageGraph["edges"][number]["condition"]>;
  /**
   * 已发布的交付评审要产出人工评审凭据。历史配置 game_video 覆盖它，以保持自己的冻结形状。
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
 * 广告系列——一条独立完整的商业广告流水线。
 *
 * 与其他 brief 型场景不同，ad_series 为产品录入、卖点抽取、campaign 概念生成、多渠道变体的规划与渲染、
 * 交付导出都配了自己的节点。它仍复用共享的表（script_episode、production_workspace、storyboard、
 * video_track），只是用广告专属的工作流节点把它们串起来。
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
  // Fork/Join：游戏片段并发渲染。
  parallelNodeIds: ["storyboard_video"],
  // 保持历史配置（已下线但仍有项目在用）逐字节兼容。
  deliveryReviewOutputObjects: ["delivery_asset"],
});

// 历史 game_video 模板仍可被既有项目解析出来；它作为新建入口在下面单独关闭。
GAME_VIDEO.published = false;

/**
 * 独立的游戏宣发场景。`game_video` 是冻结的历史 brief 模板；这张图承载新的宣发流程，
 * 与那个遗留场景不共用任何场景节点或技能路由。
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

/** 出厂内置场景；顺序只影响管理端列出内置场景的次序，不影响解析（解析按 id 匹配）。 */
export const BUILTIN_SCENARIOS: ScenarioConfigInput[] = [
  COMIC_DRAMA,
  VIDEO_COURSE,
  AD_SERIES,
  GAME_VIDEO,
  GAME_PROMO,
];

/** 按 id 在内置场景里查；null/undefined 或查不到都返回 undefined（兜底逻辑在 {@link getScenario}）。 */
export function findBuiltinScenario(
  id: string | null | undefined,
): ScenarioConfigInput | undefined {
  return BUILTIN_SCENARIOS.find((s) => s.id === id);
}

/**
 * 把场景配置组合到能力目录上。目录里已经不存在的阶段 id 会被丢掉（D5），
 * 这样一条过期的存量配置不可能渲染出并不存在的路由。
 *
 * 入参可以是 `ScenarioConfigInput`（带可选的默认字段）或已完全解析的 `ScenarioConfig`；
 * 一律先过 Zod schema 把默认值补齐。
 * `options.builtinDisplay` 只在内置默认值生效时传 true，会挂上 `scenario_<id>` 两个字典键。
 */
export function composeScenario(
  configInput: ScenarioConfigInput,
  options?: { builtinDisplay?: boolean },
): Scenario {
  // 过一遍 schema 补齐默认值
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
  // 入口阶段必须真的在组合结果里：配置写了一个被丢弃的 id 时退回首个阶段，再不行才是 novel 兜底。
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
 * 只用内置场景解析——服务端解析结果还没到时客户端的兜底，也是 DB 覆盖之下的基础层。
 * 未知 id 一律回落 comic_drama，这样既有项目的入口不会因为场景下线而打不开。
 */
export function getScenario(id: string | null | undefined): Scenario {
  const builtin = findBuiltinScenario(id) ?? COMIC_DRAMA;
  return composeScenario(builtin, { builtinDisplay: true });
}

/** 转出 `./catalog` 的阶段表；目前没有调用方从这里取（消费方直接 import 目录模块）。 */
export { STAGE_CAPABILITIES };

/**
 * 组装阶段图节点，把可选参数补上默认值：`actions` 空数组、`reviewGateId` 为 null、
 * `parallel` 为 false、`when` 为 null。
 */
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

/** 组装一条能力绑定：节点 id + 技能槽 + 任务类型 + provider 种类，字段顺序与共享 schema 一致。 */
function binding(
  nodeId: string,
  skillSlots: string[],
  taskTypes: string[],
  providerKinds: ScenarioCapabilityBinding["providerKinds"],
): ScenarioCapabilityBinding {
  return { nodeId, skillSlots, taskTypes, providerKinds };
}
