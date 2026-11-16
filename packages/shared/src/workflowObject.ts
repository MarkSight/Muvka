/**
 * 场景工作流对象化契约：内置对象目录、对象图、阶段图、能力绑定与审核门，以及图一致性的纯校验函数。
 *
 * 数据通道：内置场景与管理员的场景配置（`scenario.ts` 的 `ScenarioConfigSchema`、设置页 `ScenariosSection`）
 * 经这里校验后落库；运行侧读同一份形状——`workflowStage.ts` 换算阶段、`workflowEngine.ts` 求激活节点、
 * `packages/agent/src/workflowPolicy.ts` 与 `taskCreationPolicy.ts` 解析任务绑定。
 *
 * 不变量：
 *   1. 对象 id 必须来自内置 `CREATIVE_OBJECT_CAPABILITIES` 或场景自己的 `customObjects`；
 *      持久化的任务关联类型先经 `CREATIVE_OBJECT_KIND_ALIASES` 归一成目录 id 再比较；
 *   2. `capabilityBindings.taskTypes` 以字符串保存（旧 admin 行要能原样解析），但保存边界必须用
 *      `findUnknownBindingTaskTypes()` 拒绝未知任务类型——没有 worker 的节点会变成静默死节点。
 *
 * 边界：本模块只声明形状与纯函数校验，不做 IO、不注册 worker、不判断权限。
 */
import { z } from "zod";
import { type TaskType, TaskType as TaskTypeEnum } from "./enums.js";

/** 创作对象字段的类型集合；`asset_ref`/`media_ref` 表示值是一个资产或媒体引用 ID。 */
const CREATIVE_OBJECT_FIELD_TYPES = [
  "text",
  "rich_text",
  "number",
  "boolean",
  "enum",
  "json",
  "asset_ref",
  "media_ref",
] as const;

/** 创作对象可供生成与展示的媒体槽位。 */
const CREATIVE_OBJECT_MEDIA_SLOTS = ["text", "image", "video", "audio", "document"] as const;

/** 对象上可执行的动作；`generate_*` 需要绑定对应的任务类型，`link`/`unlink` 只改关系。 */
export const CREATIVE_OBJECT_ACTIONS = [
  "generate_text",
  "generate_prompt",
  "generate_media",
  "edit",
  "review",
  "approve",
  "export",
  "link",
  "unlink",
] as const;

/** 创作对象的生命周期阶段；建对象时默认只开 `draft`、`ready`。 */
const CREATIVE_OBJECT_LIFECYCLES = [
  "draft",
  "ready",
  "generating",
  "reviewing",
  "approved",
  "archived",
] as const;

/** 对象之间的有向关系类型；渲染成图时 `owns`/`derives_from` 决定依赖方向。 */
export const CREATIVE_OBJECT_RELATIONS = [
  "owns",
  "references",
  "derives_from",
  "renders_to",
  "reviews",
] as const;

/** 阶段图节点类型；`review` 节点只给 supervisor 角色，`branch`/`batch` 用于并行或批量分支。 */
export const WORKFLOW_NODE_TYPES = [
  "input",
  "generate",
  "edit",
  "review",
  "branch",
  "batch",
  "export",
] as const;

const CreativeObjectFieldSchema = z.object({
  key: z.string().min(1).max(80),
  type: z.enum(CREATIVE_OBJECT_FIELD_TYPES),
  required: z.boolean().default(false),
});
type CreativeObjectField = z.infer<typeof CreativeObjectFieldSchema>;

/** 一个创作对象的能力声明：字段、媒体槽位、允许的动作与生命周期。 */
export const CreativeObjectCapabilitySchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  description: z.string().max(500).default(""),
  fields: z.array(CreativeObjectFieldSchema).default([]),
  mediaSlots: z.array(z.enum(CREATIVE_OBJECT_MEDIA_SLOTS)).default([]),
  actions: z.array(z.enum(CREATIVE_OBJECT_ACTIONS)).default([]),
  lifecycle: z.array(z.enum(CREATIVE_OBJECT_LIFECYCLES)).default(["draft", "ready"]),
  /** 该对象默认归属的阶段 id；设置页在对象没有阶段时显示占位。 */
  defaultStageId: z.string().min(1).nullable().default(null),
});
/** 经 `CreativeObjectCapabilitySchema` 校验的对象能力。 */
export type CreativeObjectCapability = z.infer<typeof CreativeObjectCapabilitySchema>;

/** 对象图里的一条有向关系；两端必须是图内已有对象，由 `findBrokenObjectRelations` 校验。 */
const ScenarioObjectRelationSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  type: z.enum(CREATIVE_OBJECT_RELATIONS),
});
/** 经 `ScenarioObjectRelationSchema` 校验的对象关系。 */
export type ScenarioObjectRelation = z.infer<typeof ScenarioObjectRelationSchema>;

/** 场景的对象图：对象 id 列表与其间的关系；关系两端必须已声明，由 `findBrokenObjectRelations` 校验。 */
export const ScenarioObjectGraphSchema = z.object({
  objects: z.array(z.string().min(1)).default([]),
  relations: z.array(ScenarioObjectRelationSchema).default([]),
});
/** 经 `ScenarioObjectGraphSchema` 校验的对象图。 */
export type ScenarioObjectGraph = z.infer<typeof ScenarioObjectGraphSchema>;

const ScenarioStageNodeSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.enum(WORKFLOW_NODE_TYPES),
  label: z.string().min(1).max(120),
  inputObjects: z.array(z.string().min(1)).default([]),
  outputObjects: z.array(z.string().min(1)).default([]),
  actions: z.array(z.enum(CREATIVE_OBJECT_ACTIONS)).default([]),
  /** 绑定的审核门 id；null 表示该节点没有审核门。 */
  reviewGateId: z.string().min(1).nullable().default(null),
  /**
   * fork/join 语义：为 true 时该节点是汇合点，要等所有入边都走通才激活，
   * 用于并行分支的场景（如 game_video 同时等 gameplay_plan 与 game_assets）。
   */
  parallel: z.boolean().default(false),
  /**
   * 条件激活：设置后只有所有键值对都与场景参数/上下文全等，节点才激活；null 表示无条件。
   * 例如 `{ budget_tier: premium }` 只在高级预算下激活。
   */
  when: z.record(z.string(), z.unknown()).nullable().default(null),
});
type ScenarioStageNode = z.infer<typeof ScenarioStageNodeSchema>;
/** 允许省略带默认值字段的节点输入类型，供内置场景定义使用。 */
type ScenarioStageNodeInput = z.input<typeof ScenarioStageNodeSchema>;

/** 边条件与条件节点支持的比较算子；`in` 的值必须是数组，`exists` 只看是否有值。 */
export const EDGE_CONDITION_OPERATORS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "exists",
] as const;

/**
 * 条件边的判断条件：`field` 取上下文里的字段，按 `operator` 与 `value` 比较。
 * 求值实现见 `workflowEngine.ts`；`exists` 不需要 `value`。
 */
export const EdgeConditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(EDGE_CONDITION_OPERATORS),
  value: z.unknown().optional(),
});
/** 经 `EdgeConditionSchema` 校验的边条件。 */
export type EdgeCondition = z.infer<typeof EdgeConditionSchema>;

/** 阶段图的一条边。 */
export const ScenarioStageEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  /** 条件边的判断条件；null 表示无条件通行。 */
  condition: EdgeConditionSchema.nullable().default(null),
});
/** 经 `ScenarioStageEdgeSchema` 校验的阶段边。 */
export type ScenarioStageEdge = z.infer<typeof ScenarioStageEdgeSchema>;
/** 允许省略带默认值字段的边输入类型。 */
export type ScenarioStageEdgeInput = z.input<typeof ScenarioStageEdgeSchema>;

/** 场景的阶段图：节点与边，构成一条可判定激活状态的流程。 */
export const ScenarioStageGraphSchema = z.object({
  nodes: z.array(ScenarioStageNodeSchema).default([]),
  edges: z.array(ScenarioStageEdgeSchema).default([]),
});
/** 经 `ScenarioStageGraphSchema` 校验的阶段图。 */
export type ScenarioStageGraph = z.infer<typeof ScenarioStageGraphSchema>;
/** 允许省略带默认值字段的阶段图输入类型。 */
export type ScenarioStageGraphInput = z.input<typeof ScenarioStageGraphSchema>;

/** 节点与技能/任务/模型能力的绑定：这个节点用哪些技能槽、任务类型与 provider 类别。 */
export const ScenarioCapabilityBindingSchema = z.object({
  nodeId: z.string().min(1),
  skillSlots: z.array(z.string().min(1)).default([]),
  /** 该节点允许的任务类型；以字符串保存，写入边界用 `findUnknownBindingTaskTypes` 校验。 */
  taskTypes: z.array(z.string().min(1)).default([]),
  providerKinds: z.array(z.enum(["text", "image", "video", "tts"])).default([]),
});
/** 经 `ScenarioCapabilityBindingSchema` 校验的能力绑定。 */
export type ScenarioCapabilityBinding = z.infer<typeof ScenarioCapabilityBindingSchema>;

/** 场景的审核门：哪些对象、在什么之前需要谁确认。 */
export const ScenarioReviewGateSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  objectIds: z.array(z.string().min(1)).default([]),
  /** 这些对象必须先过门（对象 id 列表）。 */
  requiredBefore: z.array(z.string().min(1)).default([]),
  /** 审批角色；`required` 为 false 的是可选审批人。 */
  approvers: z
    .array(
      z.object({
        role: z.string().min(1),
        required: z.boolean().default(true),
      }),
    )
    .default([]),
  /** 超时小时数；null 表示不设超时。 */
  timeoutHours: z.number().positive().nullable().default(null),
  autoApproveOnTimeout: z.boolean().default(false),
  /** 门生效的附加条件，全部满足才算需要审批。 */
  conditions: z.array(EdgeConditionSchema).default([]),
});
/** 经 `ScenarioReviewGateSchema` 校验的审核门。 */
export type ScenarioReviewGate = z.infer<typeof ScenarioReviewGateSchema>;

/** 空对象图，被 `scenario.ts` 用作场景配置的默认值。 */
export const EMPTY_SCENARIO_OBJECT_GRAPH: ScenarioObjectGraph = { objects: [], relations: [] };
/** 空阶段图，同样用作场景配置的默认值。 */
export const EMPTY_SCENARIO_STAGE_GRAPH: ScenarioStageGraph = { nodes: [], edges: [] };

/** 阶段节点引用了不存在的对象；`field` 指出是输入还是输出列表。 */
interface BrokenStageObjectReference {
  nodeId: string;
  objectId: string;
  field: "inputObjects" | "outputObjects";
}

/** 审核门引用了不存在的对象；`field` 指出是对象列表还是前置列表。 */
interface BrokenReviewGateReference {
  gateId: string;
  objectId: string;
  field: "objectIds" | "requiredBefore";
}

/** 解析后的场景工作流模型，供能力绑定、阶段换算与运行视图共用。 */
export interface ScenarioWorkflowModel {
  objectGraph: ScenarioObjectGraph;
  stageGraph: ScenarioStageGraph;
  capabilityBindings: ScenarioCapabilityBinding[];
  reviewGates: ScenarioReviewGate[];
}

/** 任务绑定解析的输入。 */
interface WorkflowTaskBindingInput {
  taskType: TaskType;
  /** 任务关联对象类型；用于在多个候选节点里区分产出方与消费方。 */
  relatedObjectKind?: string | null;
  /** 期望的 provider 类别；省略时不筛。 */
  providerKind?: ScenarioCapabilityBinding["providerKinds"][number] | null;
}

/** 一次任务绑定解析的结果：命中的节点与它的能力绑定。 */
interface WorkflowTaskBindingResolution {
  node: ScenarioStageNode;
  binding: ScenarioCapabilityBinding;
}

/** 内置创作对象目录；场景可用 `customObjects` 追加自己的对象，运行时用 `findUnknownObjectIds` 校验。 */
export const CREATIVE_OBJECT_CAPABILITIES = [
  objectCapability("project", "Project", ["text"], ["edit", "review"], "agent"),
  objectCapability("novel", "Novel", ["document"], ["generate_text", "edit"], "novel"),
  objectCapability("chapter", "Chapter", ["text"], ["generate_text", "edit"], "novel"),
  objectCapability("chapter_event", "Chapter event", ["text"], ["generate_text", "edit"], "novel"),
  objectCapability("story_bible", "Story bible", ["document"], ["generate_text", "edit"], "novel"),
  objectCapability(
    "script_workspace",
    "Script workspace",
    ["document"],
    ["generate_text", "edit"],
    "script",
  ),
  objectCapability(
    "clip_plan",
    "Clip plan",
    ["document", "text"],
    ["generate_text", "edit", "review"],
    "script",
  ),
  objectCapability(
    "script_episode",
    "Script episode",
    ["text"],
    ["generate_text", "edit"],
    "script",
  ),
  objectCapability(
    "production_workspace",
    "Production workspace",
    ["document"],
    ["generate_text", "edit"],
    "production",
  ),
  objectCapability(
    "asset",
    "Asset",
    ["image", "audio"],
    ["generate_prompt", "generate_media", "edit"],
    "assets",
  ),
  objectCapability(
    "derived_asset",
    "Derived asset",
    ["image"],
    ["generate_prompt", "generate_media", "edit"],
    "assets",
  ),
  objectCapability(
    "storyboard",
    "Storyboard",
    ["image", "text"],
    ["generate_prompt", "generate_media", "edit"],
    "production",
  ),
  objectCapability(
    "video_track",
    "Video track",
    ["video", "text"],
    ["generate_prompt", "generate_media", "edit"],
    "production",
  ),
  objectCapability(
    "audio_binding",
    "Audio binding",
    ["audio"],
    ["generate_media", "edit"],
    "production",
  ),
  objectCapability(
    "media_candidate",
    "Media candidate",
    ["image", "video", "audio"],
    ["review", "approve"],
    "tasks",
  ),
  objectCapability("task", "Task", ["text"], ["review"], "tasks"),
  objectCapability(
    "game_world",
    "Game world",
    ["document", "image"],
    ["generate_text", "edit"],
    "agent",
  ),
  objectCapability(
    "game_character",
    "Game character",
    ["image"],
    ["generate_prompt", "generate_media", "edit"],
    "assets",
  ),
  objectCapability(
    "game_level",
    "Game level",
    ["image", "video"],
    ["generate_prompt", "generate_media", "edit"],
    "canvas",
  ),
  objectCapability(
    "gameplay_beat",
    "Gameplay beat",
    ["video", "text"],
    ["generate_prompt", "generate_media", "review"],
    "production",
  ),
  objectCapability("lesson", "Lesson", ["document"], ["generate_text", "edit", "review"], "script"),
  objectCapability(
    "slide",
    "Slide",
    ["document", "image"],
    ["generate_prompt", "generate_media", "edit"],
    "production",
  ),
  objectCapability(
    "instructor_avatar",
    "Instructor avatar",
    ["image", "video", "audio"],
    ["generate_prompt", "generate_media", "edit"],
    "assets",
  ),
  objectCapability(
    "product",
    "Product",
    ["image", "text"],
    ["generate_prompt", "generate_media", "edit"],
    "assets",
  ),
  objectCapability(
    "selling_point",
    "Selling point",
    ["text"],
    ["generate_text", "edit", "review"],
    "script",
  ),
  objectCapability(
    "campaign_concept",
    "Campaign concept",
    ["document", "image"],
    ["generate_text", "generate_prompt", "edit"],
    "agent",
  ),
  objectCapability(
    "channel_variant",
    "Channel variant",
    ["video", "image"],
    ["generate_media", "review", "approve"],
    "production",
  ),
  objectCapability("review_note", "Review note", ["text"], ["review", "approve"], "tasks"),
  objectCapability(
    "delivery_asset",
    "Delivery asset",
    ["video", "audio", "document"],
    ["export", "review"],
    "tasks",
  ),
  objectCapability(
    "delivery_variant",
    "Delivery variant",
    ["video", "image", "audio"],
    ["generate_media", "export", "review"],
    "tasks",
  ),
  // game_video 场景的分支类对象
  objectCapability(
    "decision_point",
    "Decision point",
    ["text", "image"],
    ["generate_text", "edit", "review"],
    "script",
  ),
  objectCapability(
    "branch_path",
    "Branch path",
    ["text", "video"],
    ["generate_text", "generate_media", "edit"],
    "script",
  ),
  objectCapability(
    "branch_graph",
    "Branch graph",
    ["document"],
    ["generate_text", "edit", "review"],
    "agent",
  ),
] as const satisfies readonly CreativeObjectCapability[];

type CreativeObjectId = (typeof CREATIVE_OBJECT_CAPABILITIES)[number]["id"];

const CREATIVE_OBJECT_IDS = new Set<string>(CREATIVE_OBJECT_CAPABILITIES.map((item) => item.id));

/**
 * 持久化任务关联类型到目录对象 id 的别名表。
 *
 * 这些字符串由任务发射方拥有、已经落库，其中几个早于本对象目录：分集制作工作区行、
 * 分镜表格文档、按分集生成的派生资产批次。改持久化取值等于重写历史并破坏去重键，
 * 所以统一在这里归一。实际发射的组合由
 * `apps/web/src/lib/server/taskCreationPolicy.test.ts` 的 `EMITTED_PAIRS` 枚举并锁定节点解析结果：
 * 少一个别名，对应目标就会落到 `unmatched`，工作流视图长期为空。
 */
export const CREATIVE_OBJECT_KIND_ALIASES: Readonly<Record<string, CreativeObjectId>> = {
  episode_workspace: "production_workspace",
  episode_production_workspace: "production_workspace",
  episode_derived_assets: "derived_asset",
  storyboard_table: "storyboard",
};

/** 把持久化的关联类型归一成目录对象 id；已经是规范 id 时原样返回，空值返回 null。 */
export function resolveCreativeObjectId(kind: string | null | undefined): string | null {
  if (!kind) return null;
  return CREATIVE_OBJECT_KIND_ALIASES[kind] ?? kind;
}

function isKnownCreativeObjectId(id: string): boolean {
  return CREATIVE_OBJECT_IDS.has(id);
}

/**
 * 列出绑定里不在内置 `TaskType` 枚举中的任务类型，供保存边界拒绝。
 *
 * 允许存未知字符串是为了让旧的 admin 行能原样解析而不在读取时抛错；但绑定里出现枚举外的
 * 任务类型永远匹配不到任何任务（`TaskCenter.create` 同样按枚举解析），放过去只会得到一个
 * 静默死节点。这里不像 `customObjects` 那样留场景级逃生口：`scenario.ts` 已说明 `customTaskTypes`
 * 为什么被移除——新任务类型必须同时进枚举、能力目录并注册 worker。
 */
export function findUnknownBindingTaskTypes(bindings: ScenarioCapabilityBinding[]): string[] {
  const unknown = new Set<string>();
  for (const binding of bindings) {
    for (const taskType of binding.taskTypes) {
      if (!TaskTypeEnum.safeParse(taskType).success) unknown.add(taskType);
    }
  }
  return [...unknown];
}

/** 判断对象 id 是否已知：先看内置目录，再看场景自定义对象。 */
function isKnownObjectId(id: string, customObjects?: readonly CreativeObjectCapability[]): boolean {
  if (CREATIVE_OBJECT_IDS.has(id)) return true;
  if (customObjects?.some((obj) => obj.id === id)) return true;
  return false;
}

/**
 * 找出对象图里不存在的对象 id（既不在内置目录，也不在 `customObjects`）。
 * 传给 `customObjects` 的通常是场景自己的扩展对象，缺省时只认内置目录。
 */
export function findUnknownObjectIds(
  graph: ScenarioObjectGraph,
  customObjects?: readonly CreativeObjectCapability[],
): string[] {
  const ids = new Set(graph.objects);
  const unknown = new Set<string>();
  for (const id of ids) {
    if (!isKnownObjectId(id, customObjects)) unknown.add(id);
  }
  return [...unknown];
}

/** 找出 `from`/`to` 指向图外对象的关系。 */
export function findBrokenObjectRelations(graph: ScenarioObjectGraph): ScenarioObjectRelation[] {
  const ids = new Set(graph.objects);
  return graph.relations.filter((relation) => !ids.has(relation.from) || !ids.has(relation.to));
}

/** 找出节点输入/输出对象引用了图外对象的位置；返回项带节点 id 与字段名，供设置页逐条报错。 */
export function findBrokenStageObjectReferences(
  graph: ScenarioObjectGraph,
  stageGraph: ScenarioStageGraph,
): BrokenStageObjectReference[] {
  const ids = new Set(graph.objects);
  const broken: BrokenStageObjectReference[] = [];
  for (const node of stageGraph.nodes) {
    for (const objectId of node.inputObjects) {
      if (!ids.has(objectId)) broken.push({ nodeId: node.id, objectId, field: "inputObjects" });
    }
    for (const objectId of node.outputObjects) {
      if (!ids.has(objectId)) broken.push({ nodeId: node.id, objectId, field: "outputObjects" });
    }
  }
  return broken;
}

/** 找出 `from`/`to` 指向不存在节点的边。 */
export function findBrokenStageEdges(stageGraph: ScenarioStageGraph): ScenarioStageEdge[] {
  const nodeIds = new Set(stageGraph.nodes.map((node) => node.id));
  return stageGraph.edges.filter((edge) => !nodeIds.has(edge.from) || !nodeIds.has(edge.to));
}

/** 找出 `nodeId` 不存在的能力绑定。 */
export function findBrokenCapabilityBindings(
  stageGraph: ScenarioStageGraph,
  bindings: ScenarioCapabilityBinding[],
): ScenarioCapabilityBinding[] {
  const nodeIds = new Set(stageGraph.nodes.map((node) => node.id));
  return bindings.filter((binding) => !nodeIds.has(binding.nodeId));
}

/** 找出审核门里引用图外对象的条目；`objectIds` 与 `requiredBefore` 都查。 */
export function findBrokenReviewGateReferences(
  graph: ScenarioObjectGraph,
  gates: ScenarioReviewGate[],
): BrokenReviewGateReference[] {
  const ids = new Set(graph.objects);
  const broken: BrokenReviewGateReference[] = [];
  for (const gate of gates) {
    for (const objectId of gate.objectIds) {
      if (!ids.has(objectId)) broken.push({ gateId: gate.id, objectId, field: "objectIds" });
    }
    for (const objectId of gate.requiredBefore) {
      if (!ids.has(objectId)) broken.push({ gateId: gate.id, objectId, field: "requiredBefore" });
    }
  }
  return broken;
}

/** 找出 `reviewGateId` 指向不存在审核门的节点。 */
export function findBrokenNodeReviewGateReferences(
  stageGraph: ScenarioStageGraph,
  gates: ScenarioReviewGate[],
): ScenarioStageNode[] {
  const gateIds = new Set(gates.map((gate) => gate.id));
  return stageGraph.nodes.filter((node) => node.reviewGateId && !gateIds.has(node.reviewGateId));
}

/** 列出所有声明了该任务类型的绑定及其节点；绑定指向不存在的节点时跳过（那属于图校验的报错范围）。 */
export function workflowTaskBindingCandidates(
  model: ScenarioWorkflowModel,
  taskType: TaskType,
): WorkflowTaskBindingResolution[] {
  const nodes = new Map(model.stageGraph.nodes.map((node) => [node.id, node]));
  const candidates: WorkflowTaskBindingResolution[] = [];
  for (const binding of model.capabilityBindings) {
    if (!binding.taskTypes.includes(taskType)) continue;
    const node = nodes.get(binding.nodeId);
    if (node) candidates.push({ node, binding });
  }
  return candidates;
}

/**
 * 解析一个任务该绑定到场景的哪个节点。
 *
 * 先按 `providerKind` 过滤候选（未指定则不过滤）；再用归一后的关联对象 id 选节点：产出该对象的
 * 节点优先，其次是消费它的节点，都不匹配时返回 null（没有候选也返回 null）。
 *
 * 产出优先是刻意的：同一对象会流经多个节点（分集剧本被一个节点写、被下一个读），命名它的任务
 * 属于写它的那个节点；否则结果会取决于绑定的数组顺序。
 */
export function resolveWorkflowTaskBinding(
  model: ScenarioWorkflowModel,
  input: WorkflowTaskBindingInput,
): WorkflowTaskBindingResolution | null {
  const candidates = workflowTaskBindingCandidates(model, input.taskType);
  if (candidates.length === 0) return null;
  const objectId = resolveCreativeObjectId(input.relatedObjectKind);
  const providerMatches = (candidate: WorkflowTaskBindingResolution) =>
    !input.providerKind || candidate.binding.providerKinds.includes(input.providerKind);
  const eligible = candidates.filter(providerMatches);
  if (!objectId) return eligible[0] ?? null;
  return (
    eligible.find((candidate) => candidate.node.outputObjects.includes(objectId)) ??
    eligible.find((candidate) => candidate.node.inputObjects.includes(objectId)) ??
    null
  );
}

/** 构造一条内置对象能力：字段与描述留空，生命周期固定开到 `approved`，其余由调用方给出。 */
function objectCapability(
  id: string,
  label: string,
  mediaSlots: Array<(typeof CREATIVE_OBJECT_MEDIA_SLOTS)[number]>,
  actions: Array<(typeof CREATIVE_OBJECT_ACTIONS)[number]>,
  defaultStageId: string,
): CreativeObjectCapability {
  return {
    id,
    label,
    description: "",
    fields: [],
    mediaSlots,
    actions,
    lifecycle: ["draft", "ready", "generating", "reviewing", "approved"],
    defaultStageId,
  };
}
