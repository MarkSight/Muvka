/**
 * 内置工作流阶段目录，以及把场景阶段图节点换算成 `WorkflowStage` 的规则。
 *
 * 数据通道：`WORKFLOW_STAGES` 与 `workflowStage()` 供 Agent 路由判断当前阶段、
 * 前置状态和允许的任务类型（`packages/agent/src/workflowPolicy.ts`）；场景节点走
 * `scenarioWorkflowStage()`，派生为 `scn:<nodeId>`，不改内置目录。
 *
 * 不变量：
 *   1. 11 个内置 id 及其顺序被 `packages/shared/src/__tests__/workflowStage.test.ts` 锁定；
 *      id 同时是导航锚点与路由里的 `stageId`，改名会让历史会话与深链失配，只能追加；
 *   2. `allowedTaskTypes` 只做路由侧过滤，真正的创建门禁在 `taskCapabilities.ts`
 *      （例如 `delivery` 声明了 `export`，但该类型当前是 `disabled`，仍然建不出来）。
 *
 * 边界：本模块只描述阶段元数据，不查库、不注册 worker、不判断任务能否创建。
 */
import type { TaskType } from "./enums.js";
import type { ScenarioWorkflowModel } from "./workflowObject.js";

/**
 * 内置阶段 id：从项目建立到交付的固定阶段名。这些是代码与持久化共用的 key，不是可翻译文案。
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
 * 场景派生阶段的 id，格式 `scn:<nodeId>`：节点 id 来自场景配置的 `stageGraph`，
 * 运行时按场景模型换算，不在内置目录里。
 */
export type ScenarioNodeStageId = `scn:${string}`;

/** 开放的工作流阶段 id：内置阶段或场景派生节点。 */
export type WorkflowStageId = BuiltinWorkflowStageId | ScenarioNodeStageId;

/** 阶段角色：`planner` 出计划、`executor` 写状态、`supervisor` 审校；决定 Agent 的完成契约。 */
export type WorkflowRole = "planner" | "executor" | "supervisor";

/** 一个工作流阶段的元数据，供 Agent 路由与技能过滤使用。 */
export interface WorkflowStage {
  id: WorkflowStageId;
  /** 该阶段声明的角色集合；当前无消费方（Agent 侧角色由 `roleFor()` 推导），仅作目录元数据。 */
  roles: readonly WorkflowRole[];
  /** 进入该阶段前必须已具备的状态 key（如 `chapters`、`scriptEpisodeId`）；缺一时不允许在该阶段建任务。 */
  requiredState: readonly string[];
  /** 该阶段允许的任务类型；只是路由侧第一道过滤，能否创建还要过 `taskCapabilities.ts` 的入口门禁。 */
  allowedTaskTypes: readonly TaskType[];
}

/** 内置阶段目录，数组顺序即阶段顺序，被测试锁定；`requiredState` 是 Agent 路由的前置条件。 */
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
    allowedTaskTypes: [
      "storyboard_image_generation",
      "prompt_generation",
      // 参考片拉片：页面路由入口，Agent 不可直接创建（门禁在 taskCapabilities）。
      "reference_breakdown",
    ],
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
    requiredState: ["voice_profiles", "storyboards"],
    allowedTaskTypes: [
      "voice_binding",
      "voice_design",
      "voice_clone_prepare",
      "tts_generation",
      "sound_recipe_render",
    ],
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

/** 按 id 取内置阶段；id 不存在时抛错（调用方传的都是代码常量，不来自用户输入）。 */
export function workflowStage(id: WorkflowStageId): WorkflowStage {
  const stage = WORKFLOW_STAGES.find((item) => item.id === id);
  if (!stage) throw new Error(`Unknown workflow stage: ${id}`);
  return stage;
}

/**
 * 把场景的 stageGraph 节点换算成 `WorkflowStage`：节点 `actions` 推导角色，
 * 能力绑定的 `taskTypes` 作为允许的任务类型，`inputObjects` 作为进入阶段的前置状态。
 *
 * 角色推导：`review` 节点只给 supervisor；`input`/`edit` 节点给 planner+executor；
 * 其余类型（generate/branch/batch/export）三者都给；只要 actions 里出现 `review` 或 `approve`
 * 就补上 supervisor。这样场景不用改内置 `WORKFLOW_STAGES` 就能被 Agent 路由认出来。
 *
 * 节点不存在时抛错；节点没有能力绑定时按空任务列表处理（该阶段只能讨论，不能建任务）。
 */
export function scenarioWorkflowStage(model: ScenarioWorkflowModel, nodeId: string): WorkflowStage {
  const node = model.stageGraph.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`Unknown scenario stage node: ${nodeId}`);

  const binding = model.capabilityBindings.find((b) => b.nodeId === nodeId);
  const allowedTaskTypes = (binding?.taskTypes ?? []) as readonly TaskType[];

  const roles = new Set<WorkflowRole>();
  if (node.type === "review") {
    roles.add("supervisor");
  } else if (node.type === "input" || node.type === "edit") {
    roles.add("planner");
    roles.add("executor");
  } else {
    // generate、branch、batch、export 节点三种角色都允许
    roles.add("planner");
    roles.add("executor");
    roles.add("supervisor");
  }
  if (node.actions.includes("review") || node.actions.includes("approve")) {
    roles.add("supervisor");
  }

  // 前置状态取节点的输入对象：这些对象存在才谈得上执行该节点
  const requiredState = node.inputObjects;

  return {
    id: `scn:${nodeId}` as ScenarioNodeStageId,
    roles: [...roles],
    requiredState,
    allowedTaskTypes,
  };
}

/** 判断阶段 id 是否为场景派生节点（`scn:` 前缀）。 */
export function isScenarioNodeStageId(id: string): id is ScenarioNodeStageId {
  return id.startsWith("scn:");
}

/** 取 `scn:` 之后的节点 id；不是场景阶段 id 时返回 null。 */
export function extractScenarioNodeId(id: WorkflowStageId): string | null {
  if (!isScenarioNodeStageId(id)) return null;
  return id.slice(4);
}
