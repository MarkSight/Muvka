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
 *
 * All mutating functions use CAS for concurrent safety. The graph topology and
 * operation states are persisted via the existing productionRuns and
 * productionOperations tables; node-level states are computed from these.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 */

import { z } from "zod";
import { and, eq } from "drizzle-orm";
import type { MarkArtLandDb } from "@markartland/db";
import { productionRuns, productionOperations, productionEvents } from "@markartland/db";
import {
  PlanIdSchema,
  NonNegativeIntSchema,
  type NodeRunState,
  type OperationEdge,
  type RunStatus,
  newId,
  now,
} from "@markartland/shared";
import { isExecutionEdge } from "@markartland/shared";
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
// Input schemas
// ---------------------------------------------------------------------------

export const StartWorkflowRunInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowRevisionId: PlanIdSchema,
    workflowRevision: NonNegativeIntSchema,
    label: z.string().max(120).default(""),
    nodeIds: z.array(PlanIdSchema).min(1).max(500),
    edges: z
      .array(
        z
          .object({
            id: PlanIdSchema,
            type: z.string().min(1),
            sourceNodeId: PlanIdSchema,
            targetNodeId: PlanIdSchema,
            condition: z.record(z.unknown()).nullable().default(null),
            label: z.string().max(120).default(""),
          })
          .strict(),
      )
      .max(2000),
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
export function workflowNodeOperationKey(
  runId: string,
  nodeId: string,
  attempt: number,
): string {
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
  if (parts.length < 4 || parts[0] !== WF_NODE_OP_PREFIX) return null;
  const attempt = parseInt(parts[3], 10);
  if (!Number.isFinite(attempt) || attempt < 1) return null;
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

  // Second pass: resolve dependency-based state for nodes without operations
  for (const nodeId of nodeIds) {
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
      if (predState === "ready" || predState === "running" || predState === "waiting_dependencies") {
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
      nodeOps.length > 0
        ? { state: nodeOps[0].state, attempt: nodeOps[0].attempt }
        : null,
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
export function startWorkflowRun(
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
      and(
        eq(productionRuns.projectId, cmd.projectId),
        eq(productionRuns.requestId, cmd.requestId),
      ),
    )
    .get();

  if (existingRun) {
    const graph = readGraphSnapshot(db, existingRun.id);
    if (graph) {
      const opStates = loadNodeOperationStates(db, existingRun.id, graph.nodeIds);
      const runState = buildRunState(existingRun, graph.nodeIds, graph.edges, opStates);
      return domainSuccess(runState, [], { reused: true });
    }
  }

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
      schemaVersion: 1,
      status: "running",
      executionMode: "auto",
      revision: 0,
      expectedDeliverables: [],
      requestId: cmd.requestId,
      requestHash: cmd.requestId,
      createdAt: at,
      updatedAt: at,
    })
    .run();

  // Freeze the graph snapshot as an immutable run_started event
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

  // Evaluate initial DAG readiness
  const operationStates = new Map<string, { state: string; attempt: number } | null>();
  for (const nodeId of cmd.nodeIds) operationStates.set(nodeId, null);

  const computedStates = evaluateDagReadiness(cmd.nodeIds, cmd.edges as OperationEdge[], operationStates);

  // Register production operations for all ready (root) nodes
  for (const nodeId of cmd.nodeIds) {
    if (computedStates.get(nodeId) === "ready") {
      registerWorkflowNodeOperation(db, cmd.projectId, runId, nodeId, 1);
    }
  }

  // Reload the run record to get the persisted revision
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) {
    return domainFailure("operation_failed", "workflow run vanished after insert");
  }

  // Build and return the full run state
  const opStates = loadNodeOperationStates(db, runId, cmd.nodeIds);
  const runState = buildRunState(run, cmd.nodeIds, cmd.edges as OperationEdge[], opStates);

  return domainSuccess(runState);
}

/**
 * Advance the workflow DAG when a node completes.
 *
 * Called when a production operation succeeds or fails. Evaluates the DAG
 * to determine which downstream nodes become ready, registers their
 * production operations, and updates the workflow run status.
 */
export function advanceNodeRun(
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

  // Update the production operation state for the completed node
  const completedOpKey = workflowNodeOperationKey(cmd.runId, cmd.completedNodeId, 1);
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
    if (state === "ready" && !existingOp) {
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
    workflowStatus === "succeeded"
      ? "completed"
      : workflowStatus === "failed" || workflowStatus === "cancelled"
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
      nextStatus === "completed" ? "run_completed" : nextStatus === "cancelled" ? "run_cancelled" : null;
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