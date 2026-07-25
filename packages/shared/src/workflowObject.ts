import { z } from "zod";
import { type TaskType, TaskType as TaskTypeEnum } from "./enums.js";

export const CREATIVE_OBJECT_FIELD_TYPES = [
  "text",
  "rich_text",
  "number",
  "boolean",
  "enum",
  "json",
  "asset_ref",
  "media_ref",
] as const;

export const CREATIVE_OBJECT_MEDIA_SLOTS = ["text", "image", "video", "audio", "document"] as const;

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

export const CREATIVE_OBJECT_LIFECYCLES = [
  "draft",
  "ready",
  "generating",
  "reviewing",
  "approved",
  "archived",
] as const;

export const CREATIVE_OBJECT_RELATIONS = [
  "owns",
  "references",
  "derives_from",
  "renders_to",
  "reviews",
] as const;

export const WORKFLOW_NODE_TYPES = [
  "input",
  "generate",
  "edit",
  "review",
  "branch",
  "batch",
  "export",
] as const;

export const CreativeObjectFieldSchema = z.object({
  key: z.string().min(1).max(80),
  type: z.enum(CREATIVE_OBJECT_FIELD_TYPES),
  required: z.boolean().default(false),
});
export type CreativeObjectField = z.infer<typeof CreativeObjectFieldSchema>;

export const CreativeObjectCapabilitySchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  description: z.string().max(500).default(""),
  fields: z.array(CreativeObjectFieldSchema).default([]),
  mediaSlots: z.array(z.enum(CREATIVE_OBJECT_MEDIA_SLOTS)).default([]),
  actions: z.array(z.enum(CREATIVE_OBJECT_ACTIONS)).default([]),
  lifecycle: z.array(z.enum(CREATIVE_OBJECT_LIFECYCLES)).default(["draft", "ready"]),
  defaultStageId: z.string().min(1).nullable().default(null),
});
export type CreativeObjectCapability = z.infer<typeof CreativeObjectCapabilitySchema>;

export const ScenarioObjectRelationSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  type: z.enum(CREATIVE_OBJECT_RELATIONS),
});
export type ScenarioObjectRelation = z.infer<typeof ScenarioObjectRelationSchema>;

export const ScenarioObjectGraphSchema = z.object({
  objects: z.array(z.string().min(1)).default([]),
  relations: z.array(ScenarioObjectRelationSchema).default([]),
});
export type ScenarioObjectGraph = z.infer<typeof ScenarioObjectGraphSchema>;

export const ScenarioStageNodeSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.enum(WORKFLOW_NODE_TYPES),
  label: z.string().min(1).max(120),
  inputObjects: z.array(z.string().min(1)).default([]),
  outputObjects: z.array(z.string().min(1)).default([]),
  actions: z.array(z.enum(CREATIVE_OBJECT_ACTIONS)).default([]),
  reviewGateId: z.string().min(1).nullable().default(null),
  /**
   * Fork/Join semantics: when true, this node is a join point that
   * waits for ALL incoming edges to complete before activating.
   * Used for parallel workflows (e.g., game_video waits for both
   * gameplay_plan and game_assets to finish).
   */
  parallel: z.boolean().default(false),
  /**
   * Conditional node activation (Phase 3.3).
   * When set, the node is only active if all key-value pairs match
   * the scenario parameters/context. Null means unconditional.
   * Example: { "budget_tier": "premium" } activates only for premium budget.
   */
  when: z.record(z.unknown()).nullable().default(null),
});
export type ScenarioStageNode = z.infer<typeof ScenarioStageNodeSchema>;
/** Input type allowing omission of defaulted fields. */
export type ScenarioStageNodeInput = z.input<typeof ScenarioStageNodeSchema>;

/**
 * Condition operators for edge conditions and conditional nodes.
 */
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
 * Edge condition schema for conditional workflow transitions.
 * When a condition is present, the edge is only traversed if the
 * condition evaluates to true against the workflow context.
 */
export const EdgeConditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(EDGE_CONDITION_OPERATORS),
  value: z.unknown().optional(),
});
export type EdgeCondition = z.infer<typeof EdgeConditionSchema>;

export const ScenarioStageEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  /** Optional condition for conditional edges. Null means unconditional. */
  condition: EdgeConditionSchema.nullable().default(null),
});
export type ScenarioStageEdge = z.infer<typeof ScenarioStageEdgeSchema>;
/** Input type allowing omission of defaulted fields. */
export type ScenarioStageEdgeInput = z.input<typeof ScenarioStageEdgeSchema>;

export const ScenarioStageGraphSchema = z.object({
  nodes: z.array(ScenarioStageNodeSchema).default([]),
  edges: z.array(ScenarioStageEdgeSchema).default([]),
});
export type ScenarioStageGraph = z.infer<typeof ScenarioStageGraphSchema>;
/** Input type allowing omission of defaulted fields. */
export type ScenarioStageGraphInput = z.input<typeof ScenarioStageGraphSchema>;

export const ScenarioCapabilityBindingSchema = z.object({
  nodeId: z.string().min(1),
  skillSlots: z.array(z.string().min(1)).default([]),
  taskTypes: z.array(z.string().min(1)).default([]),
  providerKinds: z.array(z.enum(["text", "image", "video", "tts"])).default([]),
});
export type ScenarioCapabilityBinding = z.infer<typeof ScenarioCapabilityBindingSchema>;

export const ScenarioReviewGateSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  objectIds: z.array(z.string().min(1)).default([]),
  requiredBefore: z.array(z.string().min(1)).default([]),
  // Phase 5.1: enhanced review gate fields
  approvers: z
    .array(
      z.object({
        role: z.string().min(1),
        required: z.boolean().default(true),
      }),
    )
    .default([]),
  timeoutHours: z.number().positive().nullable().default(null),
  autoApproveOnTimeout: z.boolean().default(false),
  conditions: z.array(EdgeConditionSchema).default([]),
});
export type ScenarioReviewGate = z.infer<typeof ScenarioReviewGateSchema>;

export const EMPTY_SCENARIO_OBJECT_GRAPH: ScenarioObjectGraph = { objects: [], relations: [] };
export const EMPTY_SCENARIO_STAGE_GRAPH: ScenarioStageGraph = { nodes: [], edges: [] };

export interface BrokenStageObjectReference {
  nodeId: string;
  objectId: string;
  field: "inputObjects" | "outputObjects";
}

export interface BrokenReviewGateReference {
  gateId: string;
  objectId: string;
  field: "objectIds" | "requiredBefore";
}

export interface ScenarioWorkflowModel {
  objectGraph: ScenarioObjectGraph;
  stageGraph: ScenarioStageGraph;
  capabilityBindings: ScenarioCapabilityBinding[];
  reviewGates: ScenarioReviewGate[];
}

export interface WorkflowTaskBindingInput {
  taskType: TaskType;
  relatedObjectKind?: string | null;
  providerKind?: ScenarioCapabilityBinding["providerKinds"][number] | null;
}

export interface WorkflowTaskBindingResolution {
  node: ScenarioStageNode;
  binding: ScenarioCapabilityBinding;
}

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
  // game_video branching objects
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

export type CreativeObjectId = (typeof CREATIVE_OBJECT_CAPABILITIES)[number]["id"];

const CREATIVE_OBJECT_IDS = new Set<string>(CREATIVE_OBJECT_CAPABILITIES.map((item) => item.id));

/**
 * Runtime `tasks.relatedObject.kind` values are persisted strings owned by the
 * task emitters; several of them predate this catalog and name the same
 * creative object under a different label (an episode-scoped production
 * workspace row, the storyboard table document, the per-episode derived-asset
 * batch). Renaming the persisted kinds would rewrite history and break dedupe
 * keys, so the catalog resolves them through this alias map instead. Every
 * emitted kind must resolve to a catalog id — `workflowObjectVocabulary.test.ts`
 * enumerates the emitters and locks that.
 */
export const CREATIVE_OBJECT_KIND_ALIASES: Readonly<Record<string, CreativeObjectId>> = {
  episode_workspace: "production_workspace",
  episode_production_workspace: "production_workspace",
  episode_derived_assets: "derived_asset",
  storyboard_table: "storyboard",
};

/** Persisted relatedObject.kind → catalog object id (identity when already canonical). */
export function resolveCreativeObjectId(kind: string | null | undefined): string | null {
  if (!kind) return null;
  return CREATIVE_OBJECT_KIND_ALIASES[kind] ?? kind;
}

export function isKnownCreativeObjectId(id: string): boolean {
  return CREATIVE_OBJECT_IDS.has(id);
}

/**
 * Capability bindings carry task types as plain strings so a stored admin row
 * can round-trip unknown values without throwing at parse time; the save
 * boundary rejects them here instead. A binding that names a task type that is
 * neither builtin nor registered by the scenario can never match
 * `workflowTaskBindingCandidates`, so letting one persist would produce a
 * silently dead node — the same failure mode the task center already guards
 * against for `tasks.type`.
 *
 * `customTaskTypes` mirrors `customObjects` below: a scenario that registers
 * its own task type is allowed to bind it.
 */
export function findUnknownBindingTaskTypes(
  bindings: ScenarioCapabilityBinding[],
  customTaskTypes?: readonly { id: string }[],
): string[] {
  const custom = new Set((customTaskTypes ?? []).map((entry) => entry.id));
  const unknown = new Set<string>();
  for (const binding of bindings) {
    for (const taskType of binding.taskTypes) {
      if (custom.has(taskType)) continue;
      if (!TaskTypeEnum.safeParse(taskType).success) unknown.add(taskType);
    }
  }
  return [...unknown];
}

/**
 * Check if an object id is known, considering both builtin and custom objects.
 */
export function isKnownObjectId(
  id: string,
  customObjects?: readonly CreativeObjectCapability[],
): boolean {
  if (CREATIVE_OBJECT_IDS.has(id)) return true;
  if (customObjects?.some((obj) => obj.id === id)) return true;
  return false;
}

/**
 * Find object ids in the graph that are not known (neither builtin nor custom).
 * @param graph - The object graph to check
 * @param customObjects - Optional scenario-specific custom object capabilities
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

export function findBrokenObjectRelations(graph: ScenarioObjectGraph): ScenarioObjectRelation[] {
  const ids = new Set(graph.objects);
  return graph.relations.filter((relation) => !ids.has(relation.from) || !ids.has(relation.to));
}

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

export function findBrokenStageEdges(stageGraph: ScenarioStageGraph): ScenarioStageEdge[] {
  const nodeIds = new Set(stageGraph.nodes.map((node) => node.id));
  return stageGraph.edges.filter((edge) => !nodeIds.has(edge.from) || !nodeIds.has(edge.to));
}

export function findBrokenCapabilityBindings(
  stageGraph: ScenarioStageGraph,
  bindings: ScenarioCapabilityBinding[],
): ScenarioCapabilityBinding[] {
  const nodeIds = new Set(stageGraph.nodes.map((node) => node.id));
  return bindings.filter((binding) => !nodeIds.has(binding.nodeId));
}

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

export function findBrokenNodeReviewGateReferences(
  stageGraph: ScenarioStageGraph,
  gates: ScenarioReviewGate[],
): ScenarioStageNode[] {
  const gateIds = new Set(gates.map((gate) => gate.id));
  return stageGraph.nodes.filter((node) => node.reviewGateId && !gateIds.has(node.reviewGateId));
}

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
  // Producing node wins over consuming node: one object flows through several
  // nodes (a script episode is written by one and read by the next), and a task
  // that names it belongs to the node that writes it. Without this the answer
  // would depend on binding array order.
  return (
    eligible.find((candidate) => candidate.node.outputObjects.includes(objectId)) ??
    eligible.find((candidate) => candidate.node.inputObjects.includes(objectId)) ??
    null
  );
}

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
