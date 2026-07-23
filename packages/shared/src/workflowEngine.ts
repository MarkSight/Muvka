/**
 * Workflow engine — pure functions for evaluating conditional edges,
 * resolving active nodes, and computing topological order.
 *
 * These functions are side-effect free and can be used independently
 * for workflow analysis, validation, and runtime execution.
 */

import type { EdgeCondition, ScenarioStageEdge, ScenarioStageGraph } from "./workflowObject.js";

/**
 * Workflow context for condition evaluation.
 * Keys are field names, values are the current context values.
 */
export type WorkflowContext = Record<string, unknown>;

/**
 * Evaluate a single edge condition against a workflow context.
 *
 * @param condition - The condition to evaluate
 * @param context - The current workflow context
 * @returns true if the condition is satisfied, false otherwise
 */
export function evaluateCondition(condition: EdgeCondition, context: WorkflowContext): boolean {
  const fieldValue = context[condition.field];

  switch (condition.operator) {
    case "eq":
      return fieldValue === condition.value;
    case "neq":
      return fieldValue !== condition.value;
    case "gt":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue > condition.value
        : false;
    case "gte":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue >= condition.value
        : false;
    case "lt":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue < condition.value
        : false;
    case "lte":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue <= condition.value
        : false;
    case "in":
      return Array.isArray(condition.value) ? condition.value.includes(fieldValue) : false;
    case "exists":
      return fieldValue !== undefined && fieldValue !== null;
    default:
      return false;
  }
}

/**
 * Check if an edge should be traversed given the current context.
 * Unconditional edges (condition === null) are always traversable.
 */
export function isEdgeActive(edge: ScenarioStageEdge, context: WorkflowContext): boolean {
  if (edge.condition === null || edge.condition === undefined) {
    return true;
  }
  return evaluateCondition(edge.condition, context);
}

/**
 * Check if a node's `when` condition is satisfied by the context.
 * A node with `when: null` is always condition-satisfied.
 * A node with `when: { key: value }` requires context[key] === value for all keys.
 */
export function isNodeConditionSatisfied(
  when: Record<string, unknown> | null | undefined,
  context: WorkflowContext,
): boolean {
  if (!when) return true;
  return Object.entries(when).every(([key, value]) => context[key] === value);
}

/**
 * Resolve the set of active nodes given a stage graph and context.
 *
 * A node is active if:
 * 1. It has no incoming edges (root node), OR
 * 2. At least one incoming edge is active AND the source node is active
 *
 * For nodes with `parallel: true` (join nodes), ALL predecessor nodes
 * must be active (via active edges) for the node to be active.
 *
 * @param stageGraph - The stage graph to analyze
 * @param context - The current workflow context
 * @returns Set of active node ids
 */
export function resolveActiveNodes(
  stageGraph: ScenarioStageGraph,
  context: WorkflowContext,
): Set<string> {
  const activeNodes = new Set<string>();
  const nodeIds = new Set(stageGraph.nodes.map((n) => n.id));
  const nodeMap = new Map(stageGraph.nodes.map((n) => [n.id, n]));

  // Build incoming edges map
  const incomingEdges = new Map<string, ScenarioStageEdge[]>();
  for (const node of stageGraph.nodes) {
    incomingEdges.set(node.id, []);
  }
  for (const edge of stageGraph.edges) {
    const edges = incomingEdges.get(edge.to);
    if (edges) {
      edges.push(edge);
    }
  }

  // Process nodes in topological order to ensure predecessors are evaluated first
  let order: string[];
  try {
    order = topologicalOrder(stageGraph, context);
  } catch {
    // If there's a cycle, fall back to node order
    order = stageGraph.nodes.map((n) => n.id);
  }

  for (const nodeId of order) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    // Check node's `when` condition first (Phase 3.3)
    if (!isNodeConditionSatisfied(node.when, context)) {
      continue; // Node condition not satisfied, skip activation
    }

    const incoming = incomingEdges.get(nodeId) ?? [];

    // Root nodes (no incoming edges) are always active
    if (incoming.length === 0) {
      activeNodes.add(nodeId);
      continue;
    }

    // Filter to edges from existing nodes
    const validIncoming = incoming.filter((e) => nodeIds.has(e.from));
    if (validIncoming.length === 0) {
      activeNodes.add(nodeId);
      continue;
    }

    if (node.parallel) {
      // Join node: ALL predecessor nodes must be active via active edges
      const allPredecessorsActive = validIncoming.every(
        (edge) => isEdgeActive(edge, context) && activeNodes.has(edge.from),
      );
      if (allPredecessorsActive) {
        activeNodes.add(nodeId);
      }
    } else {
      // Regular node: at least ONE predecessor must be active via an active edge
      const anyPredecessorActive = validIncoming.some(
        (edge) => isEdgeActive(edge, context) && activeNodes.has(edge.from),
      );
      if (anyPredecessorActive) {
        activeNodes.add(nodeId);
      }
    }
  }

  return activeNodes;
}

/**
 * Compute topological order of nodes in a stage graph.
 *
 * Only considers edges that are active given the context.
 * Returns nodes in an order where each node appears after all
 * its active predecessors.
 *
 * @param stageGraph - The stage graph to sort
 * @param context - The current workflow context (for edge condition evaluation)
 * @returns Array of node ids in topological order
 * @throws Error if the graph contains a cycle
 */
export function topologicalOrder(
  stageGraph: ScenarioStageGraph,
  context: WorkflowContext = {},
): string[] {
  const nodeIds = stageGraph.nodes.map((n) => n.id);
  const nodeSet = new Set(nodeIds);

  // Build adjacency list with only active edges
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of nodeIds) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  for (const edge of stageGraph.edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) continue;
    if (!isEdgeActive(edge, context)) continue;

    adjacency.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Kahn's algorithm
  const queue: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) {
      queue.push(id);
    }
  }

  const result: string[] = [];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    result.push(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  if (result.length !== nodeIds.length) {
    throw new Error("Stage graph contains a cycle");
  }

  return result;
}

/**
 * Get all predecessor nodes (direct incoming neighbors) for a given node.
 */
export function getPredecessors(stageGraph: ScenarioStageGraph, nodeId: string): string[] {
  return stageGraph.edges.filter((e) => e.to === nodeId).map((e) => e.from);
}

/**
 * Get all successor nodes (direct outgoing neighbors) for a given node.
 */
export function getSuccessors(stageGraph: ScenarioStageGraph, nodeId: string): string[] {
  return stageGraph.edges.filter((e) => e.from === nodeId).map((e) => e.to);
}

/**
 * Find root nodes (nodes with no incoming edges).
 */
export function findRootNodes(stageGraph: ScenarioStageGraph): string[] {
  const hasIncoming = new Set(stageGraph.edges.map((e) => e.to));
  return stageGraph.nodes.filter((n) => !hasIncoming.has(n.id)).map((n) => n.id);
}

/**
 * Find leaf nodes (nodes with no outgoing edges).
 */
export function findLeafNodes(stageGraph: ScenarioStageGraph): string[] {
  const hasOutgoing = new Set(stageGraph.edges.map((e) => e.from));
  return stageGraph.nodes.filter((n) => !hasOutgoing.has(n.id)).map((n) => n.id);
}
