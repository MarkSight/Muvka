/**
 * OG — operation graph: typed port-based DAG for workflow definitions
 * (D-002, D-006, D-018).
 *
 * Pure Zod schemas + side-effect-free validation — no DB, no provider.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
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
  OperationNodeSchema,
  type OperationPort,
  validateNodeKindCategory,
  validatePortUniqueness,
} from "./operationNode.js";

// ---------------------------------------------------------------------------
// Edge types — explicit semantic categories (D-006)
// ---------------------------------------------------------------------------

export const EDGE_TYPES = [
  "contains",
  "data",
  "depends_on",
  "review_required",
  "reference",
  "layout",
] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

/** Whether an edge type participates in DAG scheduling. */
export function isExecutionEdge(edgeType: EdgeType): boolean {
  return edgeType === "data" || edgeType === "depends_on" || edgeType === "review_required";
}

// ---------------------------------------------------------------------------
// Edges with typed port references (D-006)
// ---------------------------------------------------------------------------

export const OperationEdgeConditionSchema = z
  .object({
    field: z.string().min(1),
    operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "exists"]),
    value: z.unknown().optional(),
  })
  .strict();
export type OperationEdgeCondition = z.infer<typeof OperationEdgeConditionSchema>;

export const OperationEdgeSchema = z
  .object({
    id: PlanIdSchema,
    type: z.enum(EDGE_TYPES),
    sourceNodeId: PlanIdSchema,
    sourcePortId: PlanIdSchema.nullable().default(null),
    targetNodeId: PlanIdSchema,
    targetPortId: PlanIdSchema.nullable().default(null),
    /** Optional condition for conditional edges (D-006). */
    condition: OperationEdgeConditionSchema.nullable().default(null),
    label: z.string().max(120).default(""),
    /** For data edges: ordinal for deterministic array concatenation. */
    ordinal: z.number().int().nonnegative().default(0),
  })
  .strict();
export type OperationEdge = z.infer<typeof OperationEdgeSchema>;

// ---------------------------------------------------------------------------
// Full graph structure
// ---------------------------------------------------------------------------

export const OperationGraphDefinitionSchema = z
  .object({
    workflowId: PlanIdSchema,
    revision: z.number().int().nonnegative().default(0),
    nodes: z.array(PlanIdSchema).default([]),
    edges: z.array(OperationEdgeSchema).default([]),
  })
  .strict();
export type OperationGraphDefinition = z.infer<typeof OperationGraphDefinitionSchema>;

// ---------------------------------------------------------------------------
// Validation results
// ---------------------------------------------------------------------------

export interface GraphValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  details?: Record<string, unknown>;
}

export interface GraphValidationResult {
  valid: boolean;
  issues: GraphValidationIssue[];
}

// ---------------------------------------------------------------------------
// Validation: cycles (Kahn's algorithm)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Validation: dangling references (D-006)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Validation: port compatibility (D-006)
// ---------------------------------------------------------------------------

export function validatePortCompatibility(
  edge: OperationEdge,
  sourcePort: OperationPort | null,
  targetPort: OperationPort | null,
): GraphValidationIssue | null {
  if (edge.type !== "data") return null;

  // Both ports must exist for data edges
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

  // Direction check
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

  // Media type compatibility (allow "any" to match anything)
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

// ---------------------------------------------------------------------------
// Validation: multiplicity — no self-loops, no duplicate children (D-006)
// ---------------------------------------------------------------------------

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

  // Check for duplicate contains edges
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

// ---------------------------------------------------------------------------
// Full graph validation (D-006)
// ---------------------------------------------------------------------------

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

  // 1. Check that all referenced nodes exist
  const missingNodeIds = graph.nodes.filter((id) => !nodeMap.has(id));
  for (const nodeId of missingNodeIds) {
    allIssues.push({
      code: "missing_node",
      message: `Node ${nodeId} referenced in graph but not in node map`,
      details: { nodeId },
    });
  }

  // 2. Find dangling references
  allIssues.push(...findDanglingReferences(graph.nodes, graph.edges));

  // 3. Cycle detection
  const cycleResult = detectCycle(graph.nodes, graph.edges);
  allIssues.push(...cycleResult.issues);

  // 4. Port compatibility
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

  // 5. Multiplicity violations
  allIssues.push(...findMultiplicityViolations(graph.edges));

  return {
    valid: allIssues.length === 0,
    issues: allIssues,
  };
}
