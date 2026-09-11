import { createHash } from "node:crypto";
/**
 * OR — workflow run coordination (D-007, D-008, T-E02-F01-011).
 *
 * This is the coordination layer between workflow DAG definitions and actual
 * execution. It manages:
 * - Workflow run lifecycle (running / paused / completed / cancelled / blocked)
 * - Node run state machine (waiting_dependencies / ready / running / succeeded
 *   / failed / exhausted / cancelled / blocked)
 * - DAG readiness evaluation (join / conditional branches / leaf aggregation)
 * - Bridging to the existing productionOperations mechanism for execution
 * - Native audio+video run state tracking for H3/Seedance combined generation
 *
 * All mutating functions use CAS for concurrent safety. The graph topology and
 * operation states are persisted via the existing productionRuns and
 * productionOperations tables; node-level states are computed from these.
 *
 * Note nodes (category "note"): these are free-floating user annotations that
 * do not participate in DAG scheduling. They are excluded from readiness
 * evaluation and are automatically marked as "succeeded" with no operation
 * registration. This ensures that notes attached to a workflow do not block
 * execution.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import type { MarkArtLandDb } from "@markartland/db";
import {
  operationNodeRevisions,
  productionEvents,
  productionOperations,
  productionRuns,
  workflowDefinitions,
} from "@markartland/db";
import {
  type NodeRunState,
  NonNegativeIntSchema,
  type OperationEdge,
  PlanIdSchema,
  type RunStatus,
  newId,
  now,
} from "@markartland/shared";
import { OperationEdgeSchema, detectCycle, isExecutionEdge } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendRunEvent } from "./dataObjects/productionRunCommands";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Prefix for workflow run IDs stored in productionRuns. */
const WORKFLOW_RUN_PREFIX = "wfr";

/** Prefix for workflow node operation keys stored in productionOperations. */
const WF_NODE_OP_PREFIX = "wf_node";

/** The scenario marker stored in productionRuns.scenario for workflow runs. */
const WORKFLOW_SCENARIO = "workflow" as const;

/** Maximum number of retries for a failed node before it is exhausted. */
const DEFAULT_MAX_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Note node helpers — free-floating annotations excluded from DAG (E04)
// ---------------------------------------------------------------------------

/**
 * Separate note nodes (category "note") from executable node IDs.
 *
 * Note nodes are free-floating user annotations that must not participate
 * in DAG scheduling, edge validation, or readiness evaluation. They are
 * automatically treated as "succeeded" with zero operations.
 *
 * @param nodeIds - All node IDs in the workflow
 * @param latestNodeMap - Map of nodeId -> { category } from the DB
 * @returns A tuple of [executableNodeIds, noteNodeIds]
 */
function separateNoteNodes(
  nodeIds: string[],
  latestNodeMap: Map<string, { category: string }>,
): [string[], string[]] {
  const executable: string[] = [];
  const notes: string[] = [];
  for (const id of nodeIds) {
    const node = latestNodeMap.get(id);
    if (node?.category === "note") {
      notes.push(id);
    } else {
      executable.push(id);
    }
  }
  return [executable, notes];
}

/**
 * Register a "succeeded" placeholder for each note node so that the
 * workflow run considers them complete without any actual execution.
 */
function registerNoteNodePlaceholders(
  db: MarkArtLandDb,
  projectId: string,
  runId: string,
  noteNodeIds: string[],
  timestamp: number,
): void {
  for (const nodeId of noteNodeIds) {
    const opKey = workflowNodeOperationKey(runId, nodeId, 0);
    db.insert(productionOperations)
      .values({
        id: newId("wop"),
        projectId,
        runId,
        operationKey: opKey,
        attempt: 0,
        inputHash: opKey,
        state: "succeeded",
        outputRefs: [],
        updatedAt: timestamp,
      })
      .run();
  }
}

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

export const StartWorkflowRunInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowRevisionId: PlanIdSchema,
    workflowRevision: NonNegativeIntSchema,
    label: z.string().max(120).default(""),
    nodeIds: z.array(PlanIdSchema).min(1).max(500),
    edges: z.array(OperationEdgeSchema).max(2000),
    requestId: z.string().min(1).max(200),
    actor: z.string().min(1).max(200),
  })
  .strict();
export type StartWorkflowRunInput = z.infer<typeof StartWorkflowRunInputSchema>;

export const AdvanceNodeRunInputSchema = z
  .object({
    runId: PlanIdSchema,
    completedNodeId: PlanIdSchema,
    outcome: z.enum(["succeeded", "failed", "exhausted"]),
    expectedRunRevision: NonNegativeIntSchema,
    actor: z.string().min(1).max(200),
    errorCode: z.string().max(80).nullable().default(null),
    errorMessage: z.string().max(2000).nullable().default(null),
  })
  .strict();
export type AdvanceNodeRunInput = z.infer<typeof AdvanceNodeRunInputSchema>;

export const GetWorkflowRunSummaryInputSchema = z
  .object({
    runId: PlanIdSchema,
  })
  .strict();
export type GetWorkflowRunSummaryInput = z.infer<typeof GetWorkflowRunSummaryInputSchema>;

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

export interface WorkflowRunNodeState {
  nodeId: string;
  state: NodeRunState;
  attemptCount: number;
  lastError: string | null;
}

export interface WorkflowRunState {
  runId: string;
  workflowId: string;
  workflowRevision: number;
  projectId: string;
  status: RunStatus;
  revision: number;
  nodeIds: string[];
  edges: OperationEdge[];
  nodeStates: WorkflowRunNodeState[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WorkflowRunSummary {
  runId: string;
  status: RunStatus;
  workflowStatus: "succeeded" | "partial_failed" | "failed" | "cancelled" | "waiting";
  totalNodes: number;
  succeededNodes: number;
  failedNodes: number;
  waitingNodes: number;
  runningNodes: number;
  blockedNodes: number;
  nodeStates: { nodeId: string; state: NodeRunState }[];
}

export interface AdvanceNodeRunResult {
  runState: WorkflowRunState;
  newlyReadyNodes: string[];
  workflowStatus: string;
}

// ---------------------------------------------------------------------------
// Operation key helpers
// ---------------------------------------------------------------------------

/** Build the production operation key for a workflow node run attempt. */
export function workflowNodeOperationKey(runId: string, nodeId: string, attempt: number): string {
  return [WF_NODE_OP_PREFIX, runId, nodeId, String(attempt)].join("::");
}

/**
 * Parse a workflow node operation key back into its components.
 * Returns null if the key does not match the workflow node format.
 */
export function parseWorkflowNodeOperationKey(
  opKey: string,
): { runId: string; nodeId: string; attempt: number } | null {
  const parts = opKey.split("::");
  if (parts.length !== 4 || parts[0] !== WF_NODE_OP_PREFIX) return null;
  if (!parts[1] || !parts[2] || !parts[3] || !/^[1-9]\d*$/.test(parts[3])) return null;
  const attempt = Number(parts[3]);
  if (!Number.isSafeInteger(attempt) || attempt < 1) return null;
  return { runId: parts[1], nodeId: parts[2], attempt };
}

// ---------------------------------------------------------------------------
// DAG graph utilities (pure, no side effects)
// ---------------------------------------------------------------------------

/** Filter edges to only those that participate in execution scheduling. */
function executionEdges(edges: OperationEdge[]): OperationEdge[] {
  return edges.filter((e) => isExecutionEdge(e.type as Parameters<typeof isExecutionEdge>[0]));
}

/**
 * Compute the predecessor map for all nodes based on execution edges.
 * For each node ID, returns the list of node IDs that must complete first.
 */
export function computePredecessors(
  nodeIds: string[],
  edges: OperationEdge[],
): Map<string, string[]> {
  const predecessors = new Map<string, string[]>();
  for (const id of nodeIds) predecessors.set(id, []);
  for (const edge of executionEdges(edges)) {
    const list = predecessors.get(edge.targetNodeId);
    if (list !== undefined) list.push(edge.sourceNodeId);
  }
  return predecessors;
}

/**
 * Compute the successor map for all nodes based on execution edges.
 */
export function computeSuccessors(
  nodeIds: string[],
  edges: OperationEdge[],
): Map<string, string[]> {
  const successors = new Map<string, string[]>();
  for (const id of nodeIds) successors.set(id, []);
  for (const edge of executionEdges(edges)) {
    const list = successors.get(edge.sourceNodeId);
    if (list !== undefined) list.push(edge.targetNodeId);
  }
  return successors;
}

/**
 * Find root nodes — nodes with no incoming execution edges.
 */
export function findRootNodes(nodeIds: string[], edges: OperationEdge[]): string[] {
  const predecessors = computePredecessors(nodeIds, edges);
  return nodeIds.filter((id) => (predecessors.get(id)?.length ?? 0) === 0);
}

/**
 * Find leaf nodes — nodes with no outgoing execution edges.
 */
export function findLeafNodes(nodeIds: string[], edges: OperationEdge[]): string[] {
  const successors = computeSuccessors(nodeIds, edges);
  return nodeIds.filter((id) => (successors.get(id)?.length ?? 0) === 0);
}

/**
 * Evaluate the DAG to determine the current state of each node.
 *
 * @param nodeIds - All node IDs in the workflow graph
 * @param edges - All edges in the workflow graph
 * @param operationStates - Map of nodeId -> current operation state (or null if no operation yet)
 * @param maxAttempts - Map of nodeId -> maximum attempts before exhaustion
 * @returns Map of nodeId -> computed NodeRunState
 *
 * The evaluation follows these rules (D-006, D-007):
 * - Root nodes (no predecessors) with no operation record -> ready
 * - Nodes with all predecessors succeeded and no operation record -> ready
 * - Nodes with at least one predecessor that is failed/exhausted/cancelled/blocked
 *   on a non-conditional edge -> blocked
 * - Nodes with some predecessors still in progress -> waiting_dependencies
 * - Failed nodes with remaining attempts -> failed
 * - Failed nodes with all attempts exhausted -> exhausted
 * - Nodes with a running operation -> running
 */
export function evaluateDagReadiness(
  nodeIds: string[],
  edges: OperationEdge[],
  operationStates: Map<string, { state: string; attempt: number } | null>,
  maxAttempts: Map<string, number> = new Map(),
): Map<string, NodeRunState> {
  const predecessors = computePredecessors(nodeIds, edges);
  const result = new Map<string, NodeRunState>();

  // First pass: determine base state from operation records
  for (const nodeId of nodeIds) {
    const op = operationStates.get(nodeId);
    const maxRetries = maxAttempts.get(nodeId) ?? DEFAULT_MAX_ATTEMPTS;

    if (!op) {
      result.set(nodeId, "waiting_dependencies");
      continue;
    }

    switch (op.state) {
      case "registered":
      case "queued":
        result.set(nodeId, "ready");
        break;
      case "cancelled":
        result.set(nodeId, "cancelled");
        break;
      case "running":
        result.set(nodeId, "running");
        break;
      case "succeeded":
        result.set(nodeId, "succeeded");
        break;
      case "failed":
        result.set(nodeId, op.attempt >= maxRetries ? "exhausted" : "failed");
        break;
      case "exhausted":
        result.set(nodeId, "exhausted");
        break;
      default:
        result.set(nodeId, "waiting_dependencies");
    }
  }

  // Resolve in topological order so transitive failures do not depend on input order.
  const remaining = new Map([...predecessors].map(([id, deps]) => [id, deps.length]));
  const successors = computeSuccessors(nodeIds, edges);
  const ordered = nodeIds.filter((id) => remaining.get(id) === 0);
  for (const readyId of ordered)
    for (const child of successors.get(readyId) ?? []) {
      remaining.set(child, (remaining.get(child) ?? 1) - 1);
      if (remaining.get(child) === 0) ordered.push(child);
    }
  for (const nodeId of ordered) {
    const currentState = result.get(nodeId);
    if (currentState !== "waiting_dependencies") continue;

    const preds = predecessors.get(nodeId) ?? [];
    if (preds.length === 0) {
      // Root node with no operation -> ready to run
      result.set(nodeId, "ready");
      continue;
    }

    // Check all predecessors
    let allSucceededOrSkipped = true;
    let anyBlocking = false;

    for (const predId of preds) {
      const predState = result.get(predId);

      if (predState === "succeeded") continue;

      // A predecessor that is still in progress
      if (
        predState === "ready" ||
        predState === "running" ||
        predState === "waiting_dependencies"
      ) {
        allSucceededOrSkipped = false;
        continue;
      }

      // A predecessor that failed — check if the edge is conditional
      const isBlocking = !edges.some(
        (e) =>
          e.sourceNodeId === predId &&
          e.targetNodeId === nodeId &&
          isExecutionEdge(e.type as Parameters<typeof isExecutionEdge>[0]) &&
          e.condition !== null,
      );

      if (predState === "failed" || predState === "exhausted") {
        allSucceededOrSkipped = false;
        if (isBlocking) anyBlocking = true;
      } else if (predState === "cancelled" || predState === "blocked") {
        allSucceededOrSkipped = false;
        anyBlocking = true;
      }
    }

    if (allSucceededOrSkipped) {
      result.set(nodeId, "ready");
    } else if (anyBlocking) {
      result.set(nodeId, "blocked");
    }
    // Otherwise stays waiting_dependencies
  }

  return result;
}

/**
 * Compute the aggregated workflow status from node states (D-006).
 *
 * - succeeded: All required leaf nodes succeeded and all gates satisfied.
 * - partial_failed: Required nodes succeeded but optional branches failed.
 * - failed: One or more required nodes failed or exhausted.
 * - cancelled: The workflow was cancelled.
 * - waiting: Some nodes are still running or waiting for dependencies.
 */
export function computeWorkflowStatus(
  nodeStates: Map<string, NodeRunState>,
  leafNodeIds: string[],
): "succeeded" | "partial_failed" | "failed" | "cancelled" | "waiting" {
  let hasRunning = false;
  let hasWaiting = false;
  let hasFailed = false;
  let hasExhausted = false;
  let hasCancelled = false;
  let hasBlocked = false;

  for (const [_nodeId, state] of nodeStates) {
    switch (state) {
      case "succeeded":
        break;
      case "running":
      case "ready":
        hasRunning = true;
        break;
      case "waiting_dependencies":
        hasWaiting = true;
        break;
      case "failed":
        hasFailed = true;
        break;
      case "exhausted":
        hasExhausted = true;
        break;
      case "cancelled":
        hasCancelled = true;
        break;
      case "blocked":
        hasBlocked = true;
        break;
    }
  }

  if (hasCancelled) return "cancelled";
  if (hasExhausted) return "failed";
  if (hasFailed && !hasRunning && !hasWaiting) return "failed";
  if (hasFailed && (hasRunning || hasWaiting)) return "partial_failed";
  if (hasBlocked && !hasRunning && !hasWaiting) return "failed";
  if (hasRunning || hasWaiting) return "waiting";

  // All nodes terminal. Check if all required leaves succeeded.
  const allLeavesSucceeded = leafNodeIds.every((id) => nodeStates.get(id) === "succeeded");
  return allLeavesSucceeded ? "succeeded" : "partial_failed";
}

/**
 * Map an execution outcome to a production operation state string.
 */
function outcomeToOperationState(
  outcome: "succeeded" | "failed" | "exhausted",
): "succeeded" | "failed" | "exhausted" {
  return outcome;
}

// ---------------------------------------------------------------------------
// Bridge helpers — persistence via existing tables
// ---------------------------------------------------------------------------

/**
 * Read the graph snapshot from the run_started event.
 * Returns null if the event is missing or malformed.
 */
function readGraphSnapshot(
  db: MarkArtLandDb,
  runId: string,
): { nodeIds: string[]; edges: OperationEdge[] } | null {
  const event = db
    .select()
    .from(productionEvents)
    .where(and(eq(productionEvents.runId, runId), eq(productionEvents.type, "run_started")))
    .get();

  if (!event) return null;
  const payload = event.payload as Record<string, unknown>;
  const nodeIds = (payload.nodeIds as string[]) ?? [];
  const edges = (payload.edges as OperationEdge[]) ?? [];
  if (nodeIds.length === 0) return null;
  return { nodeIds, edges };
}

/**
 * Register a production operation for a workflow node when it becomes ready.
 * This bridges the DAG coordination layer to the existing execution system.
 */
function registerWorkflowNodeOperation(
  db: MarkArtLandDb,
  projectId: string,
  runId: string,
  nodeId: string,
  attempt: number,
): { operationKey: string; id: string } {
  const opKey = workflowNodeOperationKey(runId, nodeId, attempt);
  const id = newId("wop");
  const at = now();

  db.insert(productionOperations)
    .values({
      id,
      projectId,
      runId,
      operationKey: opKey,
      attempt,
      inputHash: opKey,
      state: "registered",
      outputRefs: [],
      updatedAt: at,
    })
    .run();

  return { operationKey: opKey, id };
}

/**
 * Load all production operations for a run and build a per-node state map.
 */
function loadNodeOperationStates(
  db: MarkArtLandDb,
  runId: string,
  nodeIds: string[],
): Map<string, { state: string; attempt: number } | null> {
  const ops = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.runId, runId))
    .all();

  const operationStates = new Map<string, { state: string; attempt: number } | null>();

  for (const nodeId of nodeIds) {
    const nodeOps = ops
      .filter((op) => {
        const parsed = parseWorkflowNodeOperationKey(op.operationKey);
        return parsed?.nodeId === nodeId;
      })
      .sort((a, b) => b.attempt - a.attempt);

    operationStates.set(
      nodeId,
      nodeOps[0] ? { state: nodeOps[0].state, attempt: nodeOps[0].attempt } : null,
    );
  }

  return operationStates;
}

/**
 * Build a WorkflowRunState from a production run row and its graph.
 */
function buildRunState(
  run: typeof productionRuns.$inferSelect,
  nodeIds: string[],
  edges: OperationEdge[],
  operationStates: Map<string, { state: string; attempt: number } | null>,
): WorkflowRunState {
  const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);

  const nodeStates: WorkflowRunNodeState[] = nodeIds.map((nodeId) => {
    const state = computedStates.get(nodeId) ?? "waiting_dependencies";
    const op = operationStates.get(nodeId);
    return {
      nodeId,
      state,
      attemptCount: op?.attempt ?? 0,
      lastError: null,
    };
  });

  return {
    runId: run.id,
    workflowId: run.planId,
    workflowRevision: run.planRevision,
    projectId: run.projectId,
    status: run.status as RunStatus,
    revision: run.revision,
    nodeIds,
    edges,
    nodeStates,
    createdAtMs: run.createdAt,
    updatedAtMs: run.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Coordination functions
// ---------------------------------------------------------------------------

/**
 * Start a new workflow run.
 *
 * Creates a production run record, freezes the graph as an immutable event
 * snapshot, evaluates initial DAG readiness, and registers production
 * operations for all root (ready) nodes.
 */
function startWorkflowRunInTransaction(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<WorkflowRunState> {
  const parsed = StartWorkflowRunInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "invalid startWorkflowRun input", {
      retryable: false,
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;
  const requestHash = createHash("sha256").update(JSON.stringify(cmd)).digest("hex");

  if (context.projectId && context.projectId !== cmd.projectId) {
    return domainFailure("invalid_input", "context projectId does not match the command", {
      retryable: false,
    });
  }

  // Idempotency check: same requestId + same content returns the existing run
  const existingRun = db
    .select()
    .from(productionRuns)
    .where(
      and(eq(productionRuns.projectId, cmd.projectId), eq(productionRuns.requestId, cmd.requestId)),
    )
    .get();

  if (existingRun) {
    if (existingRun.requestHash !== requestHash)
      return domainFailure(
        "version_conflict",
        "requestId already used for different workflow input",
      );
    const graph = readGraphSnapshot(db, existingRun.id);
    if (graph) {
      const opStates = loadNodeOperationStates(db, existingRun.id, graph.nodeIds);
      const runState = buildRunState(existingRun, graph.nodeIds, graph.edges, opStates);
      return domainSuccess(runState, [], { reused: true });
    }
  }

  const workflow = db
    .select()
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.id, cmd.workflowRevisionId),
        eq(workflowDefinitions.projectId, cmd.projectId),
      ),
    )
    .get();
  if (!workflow || workflow.state === "archived")
    return domainFailure("not_found", "workflow definition not found");
  if (workflow.revision !== cmd.workflowRevision)
    return domainFailure("version_conflict", "workflow definition revision changed");
  const nodes = db
    .select()
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.projectId, cmd.projectId),
        eq(operationNodeRevisions.workflowId, cmd.workflowRevisionId),
      ),
    )
    .orderBy(desc(operationNodeRevisions.revision))
    .all();
  const latest = new Map<string, (typeof nodes)[number]>();
  for (const node of nodes) if (!latest.has(node.operationId)) latest.set(node.operationId, node);
  const ids = new Set(cmd.nodeIds);
  if (
    ids.size !== cmd.nodeIds.length ||
    cmd.nodeIds.some((id) => !latest.has(id) || latest.get(id)?.state === "archived") ||
    cmd.edges.some((edge) => !ids.has(edge.sourceNodeId) || !ids.has(edge.targetNodeId))
  )
    return domainFailure("invalid_input", "workflow graph references invalid nodes");
  // ---------------------------------------------------------------
  // Filter note nodes from DAG scheduling (E04)
  // ---------------------------------------------------------------

  // Build a map of node category from the latest revisions
  const nodeCategoryMap = new Map<string, { category: string }>();
  for (const node of nodes) {
    if (!latest.has(node.operationId)) continue;
    const latestNode = latest.get(node.operationId)!;
    if (!nodeCategoryMap.has(node.operationId)) {
      nodeCategoryMap.set(node.operationId, { category: latestNode.category });
    }
  }

  const [executableNodeIds, noteNodeIds] = separateNoteNodes(
    cmd.nodeIds,
    nodeCategoryMap,
  );

  // For DAG validation, use executable node IDs only
  if (!detectCycle(executableNodeIds, cmd.edges).valid)
    return domainFailure("invalid_input", "workflow execution graph contains a cycle");
  // Conditional execution needs a persisted evaluator result; never silently ignore it.
  if (cmd.edges.some((edge) => edge.condition !== null))
    return domainFailure("invalid_input", "conditional execution is not yet supported");

  const runId = newId(WORKFLOW_RUN_PREFIX);
  const at = now();

  // Create the production run record that backs this workflow run
  db.insert(productionRuns)
    .values({
      id: runId,
      projectId: cmd.projectId,
      scenario: WORKFLOW_SCENARIO,
      planId: cmd.workflowRevisionId,
      planRevision: cmd.workflowRevision,
      schemaVersion: 3,
      status: "running",
      executionMode: "auto",
      revision: 0,
      expectedDeliverables: [],
      requestId: cmd.requestId,
      requestHash,
      createdAt: at,
      updatedAt: at,
    })
    .run();

  // Freeze the graph snapshot as an immutable run_started event
  // Note: we freeze the full node list (including note nodes) so the
  // graph display can render notes even though they don't execute.
  appendRunEvent(db, {
    runId,
    projectId: cmd.projectId,
    type: "run_started",
    actor: cmd.actor,
    payload: {
      workflowRevisionId: cmd.workflowRevisionId,
      workflowRevision: cmd.workflowRevision,
      nodeIds: cmd.nodeIds,
      edges: cmd.edges,
      label: cmd.label,
    },
  });

  // Register placeholder "succeeded" operations for note nodes
  // so they appear as completed in the run state without executing.
  if (noteNodeIds.length > 0) {
    registerNoteNodePlaceholders(db, cmd.projectId, runId, noteNodeIds, at);
  }

  // Evaluate initial DAG readiness using only executable nodes
  const operationStates = new Map<string, { state: string; attempt: number } | null>();
  for (const nodeId of executableNodeIds) operationStates.set(nodeId, null);

  const computedStates = evaluateDagReadiness(
    executableNodeIds,
    cmd.edges as OperationEdge[],
    operationStates,
  );

  // Register production operations for all ready (root) nodes
  for (const nodeId of executableNodeIds) {
    if (computedStates.get(nodeId) === "ready") {
      registerWorkflowNodeOperation(db, cmd.projectId, runId, nodeId, 1);
    }
  }

  // Reload the run record to get the persisted revision
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) {
    return domainFailure("operation_failed", "workflow run vanished after insert");
  }

  // Build and return the full run state (including note nodes)
  const opStates = loadNodeOperationStates(db, runId, cmd.nodeIds);
  const runState = buildRunState(
    run,
    cmd.nodeIds,
    cmd.edges as OperationEdge[],
    opStates,
  );

  return domainSuccess(runState);
}

/**
 * Advance the workflow DAG when a node completes.
 *
 * Called when a production operation succeeds or fails. Evaluates the DAG
 * to determine which downstream nodes become ready, registers their
 * production operations, and updates the workflow run status.
 */
function advanceNodeRunInTransaction(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<AdvanceNodeRunResult> {
  const parsed = AdvanceNodeRunInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "invalid advanceNodeRun input", {
      retryable: false,
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  // Load the run record
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, cmd.runId)).get();
  if (!run) return domainFailure("not_found", "workflow run not found");
  if (context.projectId && context.projectId !== run.projectId) {
    return domainFailure("not_found", "workflow run not found");
  }

  // CAS check: the caller must have read the current revision
  if (run.revision !== cmd.expectedRunRevision) {
    return domainFailure("version_conflict", "workflow run revision changed", {
      retryable: true,
      details: { currentRevision: run.revision },
    });
  }

  // Terminal runs cannot be advanced
  if (run.status === "completed" || run.status === "cancelled") {
    return domainFailure("invalid_transition", "workflow run is in a terminal state", {
      retryable: false,
    });
  }

  // Load the graph snapshot from the run_started event
  const graph = readGraphSnapshot(db, cmd.runId);
  if (!graph) {
    return domainFailure("operation_failed", "workflow run graph snapshot not found");
  }

  const { nodeIds, edges } = graph;

  // Note nodes are not part of the execution DAG. If a note node somehow
  // reaches the advance path, skip it — note nodes have placeholder operations
  // that start as "succeeded" and never need advancing.
  const noteCheck = db
    .select()
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.operationId, cmd.completedNodeId),
      ),
    )
    .get();
  if (noteCheck?.category === "note") {
    return domainSuccess({
      runState: buildRunState(run, nodeIds, edges, loadNodeOperationStates(db, cmd.runId, nodeIds)),
      newlyReadyNodes: [],
      workflowStatus: computeWorkflowStatus(
        evaluateDagReadiness(nodeIds, edges, loadNodeOperationStates(db, cmd.runId, nodeIds)),
        findLeafNodes(nodeIds, edges),
      ),
    }, [], { reused: true });
  }

  // Update the production operation state for the completed node
  const latestState = loadNodeOperationStates(db, cmd.runId, nodeIds).get(cmd.completedNodeId);
  const completedOpKey = workflowNodeOperationKey(
    cmd.runId,
    cmd.completedNodeId,
    latestState?.attempt ?? 1,
  );
  const opTarget = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, cmd.runId),
        eq(productionOperations.operationKey, completedOpKey),
      ),
    )
    .get();

  if (!nodeIds.includes(cmd.completedNodeId) || !opTarget)
    return domainFailure("not_found", "workflow node attempt not found");
  if (
    ["succeeded", "failed", "exhausted", "cancelled"].includes(opTarget.state) &&
    opTarget.state !== cmd.outcome
  )
    return domainFailure(
      "invalid_transition",
      "attempt already completed with a different outcome",
    );
  if (opTarget.state === cmd.outcome) {
    const operationStates = loadNodeOperationStates(db, cmd.runId, nodeIds);
    const states = evaluateDagReadiness(nodeIds, edges, operationStates);
    return domainSuccess(
      {
        runState: buildRunState(run, nodeIds, edges, operationStates),
        newlyReadyNodes: [],
        workflowStatus: computeWorkflowStatus(states, findLeafNodes(nodeIds, edges)),
      },
      [],
      { reused: true },
    );
  }
  if (opTarget) {
    const terminalStates = ["succeeded", "failed", "exhausted"];
    if (!terminalStates.includes(opTarget.state)) {
      db.update(productionOperations)
        .set({
          state: outcomeToOperationState(cmd.outcome),
          updatedAt: now(),
        })
        .where(
          and(
            eq(productionOperations.runId, cmd.runId),
            eq(productionOperations.operationKey, completedOpKey),
            eq(productionOperations.state, opTarget.state),
          ),
        )
        .run();
    }
  }

  // Reload all operation states and evaluate DAG readiness
  const operationStates = loadNodeOperationStates(db, cmd.runId, nodeIds);
  const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);

  // Find newly ready nodes (state === "ready" but no operation record yet)
  const newlyReadyNodes: string[] = [];
  for (const nodeId of nodeIds) {
    const state = computedStates.get(nodeId);
    const existingOp = operationStates.get(nodeId);
    if (run.status !== "paused" && state === "ready" && !existingOp) {
      newlyReadyNodes.push(nodeId);
    }
  }

  // Register operations for newly ready nodes
  for (const readyNodeId of newlyReadyNodes) {
    registerWorkflowNodeOperation(db, run.projectId, cmd.runId, readyNodeId, 1);
  }

  // Compute aggregated workflow status
  const leafIds = findLeafNodes(nodeIds, edges);
  const workflowStatus = computeWorkflowStatus(computedStates, leafIds);

  // Determine the next run status
  const nextStatus: RunStatus =
    run.status === "paused"
      ? "paused"
      : workflowStatus === "succeeded"
        ? "completed"
        : workflowStatus === "failed"
          ? "blocked"
          : workflowStatus === "cancelled"
            ? "cancelled"
            : "running";

  // CAS update the run status
  const updated = db
    .update(productionRuns)
    .set({
      status: nextStatus,
      revision: run.revision + 1,
      updatedAt: now(),
    })
    .where(and(eq(productionRuns.id, cmd.runId), eq(productionRuns.revision, run.revision)))
    .run();

  if (updated.changes === 0) {
    return domainFailure("version_conflict", "workflow run revision changed during advance", {
      retryable: true,
    });
  }

  // Append a completion event
  if (nextStatus !== run.status) {
    const eventType =
      nextStatus === "completed"
        ? "run_completed"
        : nextStatus === "cancelled"
          ? "run_cancelled"
          : null;
    if (eventType) {
      appendRunEvent(db, {
        runId: cmd.runId,
        projectId: run.projectId,
        type: eventType,
        actor: cmd.actor,
        payload: { workflowStatus, completedNodeId: cmd.completedNodeId },
      });
    }
  }

  // Reload the updated run and build the result
  const updatedRun = db.select().from(productionRuns).where(eq(productionRuns.id, cmd.runId)).get();
  const fullRunState = buildRunState(
    updatedRun ?? run,
    nodeIds,
    edges,
    loadNodeOperationStates(db, cmd.runId, nodeIds),
  );

  return domainSuccess({
    runState: fullRunState,
    newlyReadyNodes,
    workflowStatus,
  });
}

/**
 * Get the aggregated summary of a workflow run.
 *
 * Returns the run status, workflow-level status, and per-node state counts
 * without loading the full graph. Does not perform any writes.
 */
export function getWorkflowRunSummary(
  db: MarkArtLandDb,
  input: unknown,
): DomainResult<WorkflowRunSummary> {
  const parsed = GetWorkflowRunSummaryInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "invalid getWorkflowRunSummary input", {
      retryable: false,
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  const run = db.select().from(productionRuns).where(eq(productionRuns.id, cmd.runId)).get();
  if (!run) return domainFailure("not_found", "workflow run not found");

  const graph = readGraphSnapshot(db, cmd.runId);
  if (!graph) {
    return domainFailure("operation_failed", "workflow run graph snapshot not found");
  }

  const { nodeIds, edges } = graph;
  const operationStates = loadNodeOperationStates(db, cmd.runId, nodeIds);
  const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);
  const leafIds = findLeafNodes(nodeIds, edges);
  const workflowStatus = computeWorkflowStatus(computedStates, leafIds);

  // Count nodes by state
  let succeededNodes = 0;
  let failedNodes = 0;
  let waitingNodes = 0;
  let runningNodes = 0;
  let blockedNodes = 0;
  const nodeStateEntries: { nodeId: string; state: NodeRunState }[] = [];

  for (const nodeId of nodeIds) {
    const state = computedStates.get(nodeId) ?? "waiting_dependencies";
    nodeStateEntries.push({ nodeId, state });
    switch (state) {
      case "succeeded":
        succeededNodes++;
        break;
      case "failed":
      case "exhausted":
        failedNodes++;
        break;
      case "waiting_dependencies":
      case "ready":
        waitingNodes++;
        break;
      case "running":
        runningNodes++;
        break;
      case "blocked":
        blockedNodes++;
        break;
      case "cancelled":
        failedNodes++;
        break;
    }
  }

  return domainSuccess({
    runId: cmd.runId,
    status: run.status as RunStatus,
    workflowStatus,
    totalNodes: nodeIds.length,
    succeededNodes,
    failedNodes,
    waitingNodes,
    runningNodes,
    blockedNodes,
    nodeStates: nodeStateEntries,
  });
}
export function startWorkflowRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<WorkflowRunState> {
  const aborted = Symbol("domain rollback");
  let failure: DomainResult<WorkflowRunState> | undefined;
  try {
    return db.transaction((tx) => {
      const result = startWorkflowRunInTransaction(tx as unknown as MarkArtLandDb, context, input);
      if (!result.ok) {
        failure = result;
        throw aborted;
      }
      return result;
    });
  } catch (error) {
    if (error === aborted && failure) return failure;
    throw error;
  }
}

export function advanceNodeRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<AdvanceNodeRunResult> {
  const aborted = Symbol("domain rollback");
  let failure: DomainResult<AdvanceNodeRunResult> | undefined;
  try {
    return db.transaction((tx) => {
      const result = advanceNodeRunInTransaction(tx as unknown as MarkArtLandDb, context, input);
      if (!result.ok) {
        failure = result;
        throw aborted;
      }
      return result;
    });
  } catch (error) {
    if (error === aborted && failure) return failure;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Native audio+video tracking (E04)
// ---------------------------------------------------------------------------

/**
 * Determine whether an operation kind represents native audio+video
 * combined generation (H3 FL2VA/Ref2VA, Seedance text/reference, etc.).
 *
 * Native audio+video operations produce a single output that contains
 * both video and audio streams. They are the opposite of legacy split
 * pipelines (TTS + lipsync + video) which produce separate outputs for
 * each modality.
 *
 * @param kind - The operation kind string from the node or operation key
 * @returns true if this is a native audio+video combined generation
 */
export function isNativeAudioVideoKind(kind: string | null | undefined): boolean {
  if (!kind) return false;
  switch (kind) {
    case "video.generate.native":
    case "video.generate":
      // video.generate covers both legacy (video-only) and native
      // (audio+video) generation. The distinction is made by the
      // deployment binding's capability snapshot and the presence
      // of audio references.
      return true;
    case "audio.generate":
      return true;
    default:
      return false;
  }
}

/**
 * Check whether a production operation key corresponds to a native
 * audio+video generation step. Used for run state tracking and output
 * validation.
 */
export function isNativeAudioVideoOperation(operationType: string): boolean {
  return (
    operationType === "generate_media" ||
    operationType === "repair_media"
  );
}

/**
 * Compute whether a workflow run has native audio+video output.
 * A run has native AV output if any of its leaf operations are
 * native audio+video generations.
 *
 * This is used by downstream systems (compose, deliver) to know
 * whether the output already contains audio tracks or needs separate
 * audio handling.
 */
export function computeRunHasNativeAudioVideo(
  operationStates: Map<string, { state: string; attempt: number } | null>,
  operationKinds: Map<string, string>,
): boolean {
  for (const [nodeId, op] of operationStates) {
    if (!op || op.state !== "succeeded") continue;
    const kind = operationKinds.get(nodeId);
    if (kind && isNativeAudioVideoKind(kind)) return true;
  }
  return false;
}
