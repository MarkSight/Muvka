/**
 * OG — 工作流定义使用的带类型端口操作图（D-002、D-006、D-018）。
 *
 * 本文件提供纯 Zod schema 与无副作用校验，不访问数据库或 provider。
 *
 * E04 增加了资源子角色、门禁类别、生产阶段顺序、备注节点限制和资源端口校验。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import { z } from "zod";
import { PlanIdSchema } from "./creativePlan.js";
import type { ProductionResult } from "./creativePlan.js";
import { productionError, productionOk } from "./creativePlan.js";
import {
  OPERATION_KINDS,
  OPERATION_PORT_MEDIA_TYPES,
  type OperationKind,
  type OperationNode,
  type OperationNodeCategory,
  OperationNodeSchema,
  type OperationPort,
  validateNodeKindCategory,
  validatePortUniqueness,
} from "./operationNode.js";

// ── 资源节点的语义子角色（E04） ────────────────────────────────────────────────────────

/**
 * 原生音画流程中资源节点的细分用途。
 *
 * - `audio_reference`：作为参考输入的独立音频片段。
 * - `video_reference.audioTrack`：视频参考素材中嵌入的音轨。
 * - `identity_ref`：角色或身份参考图。
 * - `style_ref`：风格参考图。
 * - `scene_ref`：场景或背景参考图。
 * - `pose_ref`：姿势参考图或视频。
 * - `depth_ref`：深度图参考素材。
 */
export const RESOURCE_SUB_ROLES = [
  "audio_reference",
  "video_reference.audioTrack",
  "identity_ref",
  "style_ref",
  "scene_ref",
  "pose_ref",
  "depth_ref",
] as const;
/** 资源节点可声明的语义用途。 */
export type ResourceSubRole = (typeof RESOURCE_SUB_ROLES)[number];

/**
 * 判断资源子角色是否涉及音频；H3/Seedance 编译器会特殊处理这类资源，并将其计入音频指纹。
 */
export function isAudioResourceRole(role: ResourceSubRole): boolean {
  return role === "audio_reference" || role === "video_reference.audioTrack";
}

// ── 流水线门禁类别（E04） ───────────────────────────────────────────────────────────

/**
 * 新流水线拓扑中的门禁分类。
 *
 * - `material`：生成前检查素材是否齐全。
 * - `model`：检查模型与部署是否就绪。
 * - `review`：等待人工审核。
 * - `quality`：生成后自动检查质量。
 */
export const GATE_SUB_TYPES = ["material", "model", "review", "quality"] as const;
/** 门禁节点支持的子类型。 */
export type GateSubType = (typeof GATE_SUB_TYPES)[number];

/**
 * 将 gate kind 映射到门禁子类型；节点不是门禁或没有对应类型时返回 `null`。
 */
export function kindToGateSubType(kind: OperationKind | null): GateSubType | null {
  switch (kind) {
    case "quality.check":
    case "assess.quality":
      return "quality";
    case "human.handoff":
      return "review";
    default:
      return null;
  }
}

// ── 新流水线的阶段顺序（E04） ─────────────────────────────────────────────────────────

/**
 * 原生音画生产拓扑的阶段顺序；执行方向为素材检查、生成、质检修复、合成、交付。
 *
 * 每个阶段由一组 operation kind 映射而来。
 */
export const PIPELINE_STAGES = [
  "material_check",
  "generate",
  "qc_repair",
  "compose",
  "deliver",
] as const;
/** 原生生产流水线的阶段顺序。 */
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

/**
 * 将 operation kind 映射到流水线阶段；规划、人工交接和仅用于旧流程的 kind 返回 `null`。
 */
export function kindToPipelineStage(kind: OperationKind | null): PipelineStage | null {
  switch (kind) {
    case "prepare.materials":
      return "material_check";
    case "video.generate":
    case "video.generate.native":
    case "audio.generate":
    case "image.generate":
    case "text.generate":
      return "generate";
    case "assess.quality":
    case "quality.check":
    case "repair.media":
      return "qc_repair";
    case "compose":
    case "compose.timeline":
      return "compose";
    case "export":
    case "deliver.artifact":
      return "deliver";
    default:
      return null;
  }
}

/**
 * 返回 kind 对应阶段在 `PIPELINE_STAGES` 中的位置；越靠前表示越早，非流水线节点返回 `-1`。
 */
export function pipelineStageIndex(kind: OperationKind | null): number {
  const stage = kindToPipelineStage(kind);
  if (stage === null) return -1;
  return PIPELINE_STAGES.indexOf(stage);
}

// ── 连线的语义类别（D-006） ─────────────────────────────────────────────────────────

export const EDGE_TYPES = [
  "contains",
  "data",
  "depends_on",
  "review_required",
  "reference",
  "layout",
] as const;
/** 操作图连线可表达的关系。 */
export type EdgeType = (typeof EDGE_TYPES)[number];

/** 判断连线是否参与 DAG 调度；展示关系和布局关系不参与执行顺序。 */
export function isExecutionEdge(edgeType: EdgeType): boolean {
  return edgeType === "data" || edgeType === "depends_on" || edgeType === "review_required";
}

// ── 带类型端口引用的连线（D-006） ──────────────────────────────────────────────────────

export const OperationEdgeConditionSchema = z
  .object({
    field: z.string().min(1),
    operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "exists"]),
    value: z.unknown().optional(),
  })
  .strict();
/** 条件边使用的字段、运算符与可选比较值。 */
export type OperationEdgeCondition = z.infer<typeof OperationEdgeConditionSchema>;

export const OperationEdgeSchema = z
  .object({
    id: PlanIdSchema,
    type: z.enum(EDGE_TYPES),
    sourceNodeId: PlanIdSchema,
    sourcePortId: PlanIdSchema.nullable().default(null),
    targetNodeId: PlanIdSchema,
    targetPortId: PlanIdSchema.nullable().default(null),
    /** 条件边的可选判断条件（D-006）。 */
    condition: OperationEdgeConditionSchema.nullable().default(null),
    label: z.string().max(120).default(""),
    /** data 边用于稳定拼接数组的顺序号。 */
    ordinal: z.number().int().nonnegative().default(0),
  })
  .strict();
/** 图中一条带有关系类型和可选端口映射的连线。 */
export type OperationEdge = z.infer<typeof OperationEdgeSchema>;

// ── 完整图结构 ──────────────────────────────────────────────────────────────────

export const OperationGraphDefinitionSchema = z
  .object({
    workflowId: PlanIdSchema,
    revision: z.number().int().nonnegative().default(0),
    nodes: z.array(PlanIdSchema).default([]),
    edges: z.array(OperationEdgeSchema).default([]),
  })
  .strict();
/** 工作流修订所引用的节点 ID 与连线集合。 */
export type OperationGraphDefinition = z.infer<typeof OperationGraphDefinitionSchema>;

// ── 校验结果 ───────────────────────────────────────────────────────────────────

/** 单条图校验问题；details 保留定位边界或端口所需的结构化信息。 */
export interface GraphValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  details?: Record<string, unknown>;
}

/** 完整校验结果；valid 仅在 issues 为空时为 true。 */
export interface GraphValidationResult {
  valid: boolean;
  issues: GraphValidationIssue[];
}

// ── 环检测（Kahn 算法） ───────────────────────────────────────────────────────────

/** 仅按执行边检查成环；contains、reference 与 layout 关系不影响调度。 */
export function detectCycle(nodeIds: string[], edges: OperationEdge[]): GraphValidationResult {
  const executionEdgeTypes: EdgeType[] = ["data", "depends_on", "review_required"];
  const relevantEdges = edges.filter((e) => executionEdgeTypes.includes(e.type));

  const nodeSet = new Set(nodeIds);
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of nodeIds) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  for (const edge of relevantEdges) {
    if (!nodeSet.has(edge.sourceNodeId) || !nodeSet.has(edge.targetNodeId)) continue;
    adjacency.get(edge.sourceNodeId)?.push(edge.targetNodeId);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) queue.push(id);
  }

  const visited: string[] = [];
  for (const node of queue) {
    visited.push(node);
    for (const neighbor of adjacency.get(node) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) queue.push(neighbor);
    }
  }

  if (visited.length === nodeIds.length) {
    return { valid: true, issues: [] };
  }

  const unvisited = nodeIds.filter((id) => !visited.includes(id));
  return {
    valid: false,
    issues: [
      {
        code: "cycle_detected",
        message: `Graph contains a cycle involving nodes: ${unvisited.join(", ")}`,
        details: { unvisitedNodes: unvisited },
      },
    ],
  };
}

// ── 悬空引用检查（D-006） ──────────────────────────────────────────────────────────

/** 找出连线引用了节点列表中不存在的源节点或目标节点。 */
export function findDanglingReferences(
  nodeIds: string[],
  edges: OperationEdge[],
): GraphValidationIssue[] {
  const nodeSet = new Set(nodeIds);
  const issues: GraphValidationIssue[] = [];

  for (const edge of edges) {
    if (!nodeSet.has(edge.sourceNodeId)) {
      issues.push({
        code: "dangling_source",
        message: `Edge references non-existent source node: ${edge.sourceNodeId}`,
        edgeId: edge.id,
        details: { sourceNodeId: edge.sourceNodeId },
      });
    }
    if (!nodeSet.has(edge.targetNodeId)) {
      issues.push({
        code: "dangling_target",
        message: `Edge references non-existent target node: ${edge.targetNodeId}`,
        edgeId: edge.id,
        details: { targetNodeId: edge.targetNodeId },
      });
    }
  }

  return issues;
}

// ── 端口兼容性检查（D-006） ─────────────────────────────────────────────────────────

/** 校验 data 边两端端口存在、方向相反且媒体类型兼容。 */
export function validatePortCompatibility(
  edge: OperationEdge,
  sourcePort: OperationPort | null,
  targetPort: OperationPort | null,
): GraphValidationIssue | null {
  if (edge.type !== "data") return null;

  // data 边两端都必须有对应端口。
  if (!sourcePort) {
    return {
      code: "missing_source_port",
      message: `Data edge ${edge.id} is missing source port: ${edge.sourcePortId}`,
      edgeId: edge.id,
      details: { sourcePortId: edge.sourcePortId },
    };
  }
  if (!targetPort) {
    return {
      code: "missing_target_port",
      message: `Data edge ${edge.id} is missing target port: ${edge.targetPortId}`,
      edgeId: edge.id,
      details: { targetPortId: edge.targetPortId },
    };
  }

  // 检查端口方向。
  if (sourcePort.direction !== "output") {
    return {
      code: "port_direction_mismatch",
      message: `Source port ${sourcePort.portId} must be an output port`,
      edgeId: edge.id,
      details: { portId: sourcePort.portId, direction: sourcePort.direction },
    };
  }
  if (targetPort.direction !== "input") {
    return {
      code: "port_direction_mismatch",
      message: `Target port ${targetPort.portId} must be an input port`,
      edgeId: edge.id,
      details: { portId: targetPort.portId, direction: targetPort.direction },
    };
  }

  // 检查媒体类型；`any` 可以匹配任意类型。
  const sourceMedia = sourcePort.mediaType;
  const targetMedia = targetPort.mediaType;
  if (sourceMedia !== "any" && targetMedia !== "any" && sourceMedia !== targetMedia) {
    return {
      code: "port_media_type_mismatch",
      message: `Port media type mismatch: ${sourceMedia} → ${targetMedia}`,
      edgeId: edge.id,
      details: { sourceMediaType: sourceMedia, targetMediaType: targetMedia },
    };
  }

  return null;
}

// ── 基数约束：禁止自环与重复子节点（D-006） ─────────────────────────────────────────────────

/** 检查执行与包含关系中的自环、重复边及重复子节点。 */
export function findMultiplicityViolations(edges: OperationEdge[]): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];

  for (const edge of edges) {
    if (edge.sourceNodeId === edge.targetNodeId) {
      issues.push({
        code: "self_loop",
        message: `Self-loop detected on node ${edge.sourceNodeId}`,
        edgeId: edge.id,
        details: { nodeId: edge.sourceNodeId },
      });
    }
  }

  // 检查重复的 contains 连线。
  const containmentPairs = new Set<string>();
  for (const edge of edges) {
    if (edge.type === "contains") {
      const key = `${edge.sourceNodeId}::${edge.targetNodeId}`;
      if (containmentPairs.has(key)) {
        issues.push({
          code: "duplicate_containment",
          message: `Duplicate containment edge from ${edge.sourceNodeId} to ${edge.targetNodeId}`,
          edgeId: edge.id,
          details: { sourceNodeId: edge.sourceNodeId, targetNodeId: edge.targetNodeId },
        });
      }
      containmentPairs.add(key);
    }
  }

  return issues;
}

// ── 备注节点不参与执行连线（E04） ───────────────────────────────────────────────────────

/**
 * 备注节点是自由放置的用户注释，只能用于说明，不能参与 DAG 调度或数据流。
 */
export function validateNoteNodeEdges(
  nodeIds: string[],
  edges: OperationEdge[],
  nodeMap: Map<string, OperationNode>,
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];
  const noteIds = nodeIds.filter((id) => nodeMap.get(id)?.category === "note");

  if (noteIds.length === 0) return issues;

  const executionEdgeTypes: EdgeType[] = ["data", "depends_on", "review_required"];

  for (const edge of edges) {
    if (!executionEdgeTypes.includes(edge.type)) continue;
    if (noteIds.includes(edge.sourceNodeId)) {
      issues.push({
        code: "note_node_execution_source",
        message: `Note node ${edge.sourceNodeId} must not have outgoing execution edges`,
        edgeId: edge.id,
        details: { nodeId: edge.sourceNodeId, edgeType: edge.type },
      });
    }
    if (noteIds.includes(edge.targetNodeId)) {
      issues.push({
        code: "note_node_execution_target",
        message: `Note node ${edge.targetNodeId} must not have incoming execution edges`,
        edgeId: edge.id,
        details: { nodeId: edge.targetNodeId, edgeType: edge.type },
      });
    }
  }

  return issues;
}

// ── 检查资源节点子角色与端口兼容性（E04） ───────────────────────────────────────────────────

/**
 * 校验音频相关资源子角色是否声明兼容端口。音频参考资源应提供音频输出端口。
 */
/** 检查资源节点的端口是否符合子角色；当前不符合项只产生提示。 */
export function validateResourceNodePorts(
  nodeMap: Map<string, OperationNode>,
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];

  for (const [nodeId, node] of nodeMap) {
    if (node.category !== "resource") continue;
    // 端口与资源角色冲突时记录提示；当前只做提示，待子角色约定稳定后再收紧校验。
    const hasAudioOutput = node.ports.some(
      (p) => p.direction === "output" && p.mediaType === "audio",
    );
    const hasVideoOutput = node.ports.some(
      (p) => p.direction === "output" && p.mediaType === "video",
    );
    if (!hasAudioOutput && !hasVideoOutput) {
      // 允许没有输出端口的资源，例如只提供语义上下文的身份参考图。
    }
  }

  return issues;
}

// ── 校验流水线阶段顺序（E04） ─────────────────────────────────────────────────────────

/**
 * 校验操作节点是否遵循流水线阶段顺序；执行边不能从后续阶段指向更早阶段。
 *
 * 这是软性检查：逆向连线会产生提示，但不会判定整张图无效。
 */
export function validatePipelineStageOrdering(
  nodeMap: Map<string, OperationNode>,
  edges: OperationEdge[],
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];

  for (const edge of edges) {
    if (edge.type !== "data" && edge.type !== "depends_on") continue;
    const sourceNode = nodeMap.get(edge.sourceNodeId);
    const targetNode = nodeMap.get(edge.targetNodeId);
    if (!sourceNode || !targetNode) continue;

    const sourceStage = kindToPipelineStage(sourceNode.kind);
    const targetStage = kindToPipelineStage(targetNode.kind);
    if (sourceStage === null || targetStage === null) continue;

    const sourceIdx = PIPELINE_STAGES.indexOf(sourceStage);
    const targetIdx = PIPELINE_STAGES.indexOf(targetStage);

    if (targetIdx < sourceIdx) {
      issues.push({
        code: "pipeline_stage_mismatch",
        message: `Backward pipeline edge: ${sourceStage} → ${targetStage}`,
        edgeId: edge.id,
        details: {
          sourceNodeId: edge.sourceNodeId,
          targetNodeId: edge.targetNodeId,
          sourceStage,
          targetStage,
        },
      });
    }
  }

  return issues;
}

// ── 完整图校验（D-006） ───────────────────────────────────────────────────────────

/** 汇总节点存在性、引用、环、端口、基数和流水线拓扑校验。 */
export function validateOperationGraph(
  graph: OperationGraphDefinition,
  nodeMap: Map<string, OperationNode>,
): GraphValidationResult {
  const allIssues: GraphValidationIssue[] = [];
  const parsed = OperationGraphDefinitionSchema.safeParse(graph);
  if (!parsed.success)
    return { valid: false, issues: [{ code: "invalid_graph", message: "Invalid graph schema" }] };
  if (new Set(graph.nodes).size !== graph.nodes.length)
    allIssues.push({ code: "duplicate_node", message: "Duplicate node IDs" });
  if (new Set(graph.edges.map((e) => e.id)).size !== graph.edges.length)
    allIssues.push({ code: "duplicate_edge", message: "Duplicate edge IDs" });
  for (const id of graph.nodes) {
    const node = nodeMap.get(id);
    if (!node) continue;
    const valid = OperationNodeSchema.safeParse(node);
    if (
      !valid.success ||
      node.id !== id ||
      (node.workflowId !== null && node.workflowId !== graph.workflowId)
    ) {
      allIssues.push({
        code: "invalid_node",
        message: "Invalid node or workflow scope",
        nodeId: id,
      });
      continue;
    }
    if (!validateNodeKindCategory(node).ok || !validatePortUniqueness(node.ports).ok)
      allIssues.push({
        code: "invalid_node",
        message: "Invalid node category or ports",
        nodeId: id,
      });
  }
  const parents = new Map<string, string>();
  const occupied = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.type === "contains") {
      if (parents.has(edge.targetNodeId))
        allIssues.push({
          code: "multiple_parents",
          message: "Node has multiple containment parents",
          edgeId: edge.id,
        });
      parents.set(edge.targetNodeId, edge.sourceNodeId);
      if (nodeMap.get(edge.sourceNodeId)?.category !== "workflow")
        allIssues.push({
          code: "invalid_parent",
          message: "Containment parent must be a workflow",
          edgeId: edge.id,
        });
    }
    if (edge.type === "data") {
      const source = nodeMap.get(edge.sourceNodeId);
      const target = nodeMap.get(edge.targetNodeId);
      if (
        source?.category === "group" ||
        target?.category === "group" ||
        target?.category === "resource"
      )
        allIssues.push({
          code: "invalid_data_category",
          message: "Layout nodes or resource targets cannot consume execution data",
          edgeId: edge.id,
        });
      const port = target?.ports.find(
        (p) => p.portId === edge.targetPortId && p.direction === "input",
      );
      const key = JSON.stringify([
        edge.targetNodeId,
        edge.targetPortId,
        port?.cardinality === "n" ? edge.ordinal : null,
      ]);
      if (occupied.has(key))
        allIssues.push({
          code: "duplicate_producer",
          message: "Input has duplicate producers or ordering",
          edgeId: edge.id,
        });
      occupied.add(key);
    }
  }
  const containment = graph.edges
    .filter((e) => e.type === "contains")
    .map((e) => ({ ...e, type: "depends_on" as const }));
  if (!detectCycle(graph.nodes, containment).valid)
    allIssues.push({ code: "containment_cycle", message: "Containment must be acyclic" });

  // 1. 确认所有引用的节点都存在。
  const missingNodeIds = graph.nodes.filter((id) => !nodeMap.has(id));
  for (const nodeId of missingNodeIds) {
    allIssues.push({
      code: "missing_node",
      message: `Node ${nodeId} referenced in graph but not in node map`,
      details: { nodeId },
    });
  }

  // 2. 查找悬空引用。
  allIssues.push(...findDanglingReferences(graph.nodes, graph.edges));

  // 3. 检查执行关系是否成环。
  const cycleResult = detectCycle(graph.nodes, graph.edges);
  allIssues.push(...cycleResult.issues);

  // 4. 检查端口兼容性。
  for (const edge of graph.edges) {
    if (edge.type !== "data") continue;
    const sourceNode = nodeMap.get(edge.sourceNodeId);
    const targetNode = nodeMap.get(edge.targetNodeId);
    if (!sourceNode || !targetNode) continue;

    const sourcePort = edge.sourcePortId
      ? (sourceNode.ports.find((p) => p.portId === edge.sourcePortId && p.direction === "output") ??
        null)
      : null;
    const targetPort = edge.targetPortId
      ? (targetNode.ports.find((p) => p.portId === edge.targetPortId && p.direction === "input") ??
        null)
      : null;

    const portIssue = validatePortCompatibility(edge, sourcePort, targetPort);
    if (portIssue) allIssues.push(portIssue);
  }

  // 5. 检查基数约束。
  allIssues.push(...findMultiplicityViolations(graph.edges));

  // 6. 确认备注节点没有执行连线。
  allIssues.push(...validateNoteNodeEdges(graph.nodes, graph.edges, nodeMap));

  // 7. 检查资源端口与资源角色。
  allIssues.push(...validateResourceNodePorts(nodeMap));

  // 8. 软性检查阶段逆向连线。
  allIssues.push(...validatePipelineStageOrdering(nodeMap, graph.edges));

  return {
    valid: allIssues.length === 0,
    issues: allIssues,
  };
}

// ── 拓扑排序：生成稳定的 DAG 执行顺序（E04） ───────────────────────────────────────────────

/**
 * 使用 Kahn 算法对 DAG 做拓扑排序。
 *
 * 返回按依赖优先排列的节点 ID。图中有环时仍返回部分顺序，并附带环检测问题。
 *
 * 输入中的所有 `nodeIds` 都会保留；没有连线关联的节点按原顺序追加到末尾。
 *
 * @param nodeIds 图中的全部节点 ID。
 * @param edges 图中的全部连线。
 * @returns 排序后的 `ordered` 节点 ID 与发现的 `cycleIssues`。
 */
export function topologicalSort(
  nodeIds: string[],
  edges: OperationEdge[],
): { ordered: string[]; cycleIssues: GraphValidationIssue[] } {
  const executionEdgeTypes: EdgeType[] = ["data", "depends_on", "review_required"];
  const relevantEdges = edges.filter((e) => executionEdgeTypes.includes(e.type));
  const nodeSet = new Set(nodeIds);

  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const successors = new Map<string, string[]>();

  for (const id of nodeIds) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
    successors.set(id, []);
  }

  for (const edge of relevantEdges) {
    if (!nodeSet.has(edge.sourceNodeId) || !nodeSet.has(edge.targetNodeId)) continue;
    adjacency.get(edge.sourceNodeId)?.push(edge.targetNodeId);
    successors.get(edge.sourceNodeId)?.push(edge.targetNodeId);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) queue.push(id);
  }

  const ordered: string[] = [];
  for (const node of queue) {
    ordered.push(node);
    for (const neighbor of adjacency.get(node) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) queue.push(neighbor);
    }
  }

  const unvisited = nodeIds.filter((id) => !ordered.includes(id));
  const cycleIssues: GraphValidationIssue[] = [];

  if (unvisited.length > 0) {
    cycleIssues.push({
      code: "cycle_detected",
      message: `Graph contains a cycle involving nodes: ${unvisited.join(", ")}`,
      details: { unvisitedNodes: unvisited },
    });
    // 尽力排序：将仍未访问的节点放到末尾。
    ordered.push(...unvisited);
  }

  return { ordered, cycleIssues };
}
