import { z } from "zod";
import type { TaskType } from "./enums.js";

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
});
export type ScenarioStageNode = z.infer<typeof ScenarioStageNodeSchema>;

export const ScenarioStageEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
});
export type ScenarioStageEdge = z.infer<typeof ScenarioStageEdgeSchema>;

export const ScenarioStageGraphSchema = z.object({
  nodes: z.array(ScenarioStageNodeSchema).default([]),
  edges: z.array(ScenarioStageEdgeSchema).default([]),
});
export type ScenarioStageGraph = z.infer<typeof ScenarioStageGraphSchema>;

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
] as const satisfies readonly CreativeObjectCapability[];

export type CreativeObjectId = (typeof CREATIVE_OBJECT_CAPABILITIES)[number]["id"];

const CREATIVE_OBJECT_IDS = new Set<string>(CREATIVE_OBJECT_CAPABILITIES.map((item) => item.id));

export function isKnownCreativeObjectId(id: string): boolean {
  return CREATIVE_OBJECT_IDS.has(id);
}

export function findUnknownObjectIds(graph: ScenarioObjectGraph): string[] {
  const ids = new Set(graph.objects);
  const unknown = new Set<string>();
  for (const id of ids) {
    if (!isKnownCreativeObjectId(id)) unknown.add(id);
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
  return (
    candidates.find((candidate) => {
      const providerMatches =
        !input.providerKind || candidate.binding.providerKinds.includes(input.providerKind);
      const objectMatches =
        !input.relatedObjectKind ||
        candidate.node.inputObjects.includes(input.relatedObjectKind) ||
        candidate.node.outputObjects.includes(input.relatedObjectKind);
      return providerMatches && objectMatches;
    }) ?? null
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
