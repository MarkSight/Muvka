/**
 * ORM — unified read model for workflow / operation views (D-010, D-008,
 * T-E04-F01-022).
 *
 * This module provides read-only projections that combine workflow definitions
 * with current run state, node details, attempt history, and available actions.
 * All functions are pure queries — they never perform writes or start new
 * operations.
 *
 * Updated for 原生音画节点制作重塑 (T-E06-F01-039):
 * - Added support for 视听创作方案 node types: resource, operation
 *   (prepare/generate/assess/repair/compose/deliver), gate, group, note
 * - Added native audio+video operation read model (H3 FL2VA/Ref2VA,
 *   Seedance 2.5 text/reference/edit/extend)
 * - Legacy node types (tts_generation, video_lipsync, voice_binding) marked
 *   as legacyOnly — new graphs must not create them
 *
 * Performance targets (D-013):
 * - 1000 resources + 500 operations + 2000 edges
 * - Viewport only loads visible summary (paginated)
 * - Graph validation O(V+E), not O(V*E)
 * - Uses ProjectChange event system for cache invalidation
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import type { MarkArtLandDb } from "@markartland/db";
import {
  operationEdges,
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
  OperationEdgeSchema,
  type OperationNode,
  OperationNodeSchema,
  type OperationPort,
  PlanIdSchema,
  PositiveIntSchema,
  type ProductionResult,
  type RunEvent,
  type RunEventType,
  type RunStatus,
  productionError,
  productionOk,
} from "@markartland/shared";
import { type GraphValidationResult, validateOperationGraph } from "@markartland/shared";
import type { ProjectChange } from "@markartland/shared";
import { and, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  computeWorkflowStatus,
  evaluateDagReadiness,
  findLeafNodes,
  parseWorkflowNodeOperationKey,
  workflowNodeOperationKey,
} from "./operationRuns";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum items returned per paginated page. */
const MAX_PAGE_SIZE = 100;
function nodeKeyFilter(nodeId: string) {
  const escaped = nodeId.replace(/[!%_]/g, (c) => `!${c}`);
  return sql`${productionOperations.operationKey} LIKE ${`wf!_node::%::${escaped}::%`} ESCAPE '!'`;
}

/** Default page size when not specified. */
const DEFAULT_PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Input / output schemas
// ---------------------------------------------------------------------------

export const GetWorkflowViewInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    projectId: PlanIdSchema,
    includeGraph: z.boolean().default(true),
    includeRunState: z.boolean().default(true),
  })
  .strict();
export type GetWorkflowViewInput = z.infer<typeof GetWorkflowViewInputSchema>;

export const GetOperationViewInputSchema = z
  .object({
    operationId: PlanIdSchema,
    projectId: PlanIdSchema,
  })
  .strict();
export type GetOperationViewInput = z.infer<typeof GetOperationViewInputSchema>;

export const GetOperationAttemptInputSchema = z
  .object({
    attemptId: PlanIdSchema,
    projectId: PlanIdSchema,
  })
  .strict();
export type GetOperationAttemptInput = z.infer<typeof GetOperationAttemptInputSchema>;

export const ListOperationAttemptsInputSchema = z
  .object({
    operationId: PlanIdSchema,
    projectId: PlanIdSchema,
    cursor: z.string().max(256).nullable().default(null),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  })
  .strict();
export type ListOperationAttemptsInput = z.infer<typeof ListOperationAttemptsInputSchema>;

// ---------------------------------------------------------------------------
// 视听创作方案 node type categories (T-E06-F01-039)
// ---------------------------------------------------------------------------

/**
 * Node category for the 视听创作方案 (Audio-Visual Creative Plan) operation graph.
 *
 * These extend the existing OperationNode kind system with the new node types
 * defined in the native audio+video node production redesign.
 *
 * | category   | sub-types                                                         |
 * |------------|-------------------------------------------------------------------|
 * | resource   | reference_image, reference_video, reference_audio, plan_slice     |
 * | operation  | prepare, generate, assess, repair, compose, deliver               |
 * | gate       | material, model, review, quality                                  |
 * | group      | narrative_unit, batch                                             |
 * | note       | annotation, manual_mark                                           |
 *
 * Legacy-only types (tts_generation, video_lipsync, voice_binding) retain
 * their existing kind values but are marked legacyOnly in new graph schemas.
 */
export const CREATIVE_PLAN_CATEGORIES = [
  "resource",
  "operation",
  "gate",
  "group",
  "note",
] as const;
export type CreativePlanCategory = (typeof CREATIVE_PLAN_CATEGORIES)[number];

/** Operation sub-kinds for "operation" category nodes. */
export const OPERATION_KINDS = [
  "prepare",
  "generate",
  "assess",
  "repair",
  "compose",
  "deliver",
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/** Gate sub-kinds for "gate" category nodes. */
export const GATE_KINDS = ["material", "model", "review", "quality"] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** Native audio+video generation modes. */
export type NativeAvMode =
  | "h3_fl2va"
  | "h3_ref2va"
  | "seedance_text"
  | "seedance_reference"
  | "seedance_edit"
  | "seedance_extend";

/**
 * Native audio+video operation snapshot — frozen at invocation time.
 * Mirrors the design doc's requirement that each operation has
 * model/mode/deployment snapshot (D-008).
 */
export interface NativeAvOperationSnapshot {
  /** Deployment binding id (e.g. "h3.local.comfy.fl2va"). */
  deploymentId: string;
  /** Generation mode for this operation. */
  mode: NativeAvMode;
  /** Model reference at time of invocation. */
  modelName: string;
  /** Whether native audio output is expected (always true for H3/Seedance). */
  hasNativeAudio: true;
  /** Provider id (e.g. "comfyui", "hailuo-minimax", "seedance-volcengine"). */
  providerId: string;
}

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

export type WorkflowAction =
  | "start"
  | "pause"
  | "resume"
  | "cancel"
  | "retry_failed"
  | "view_graph"
  | "view_history";

/**
 * The combined view of a workflow definition plus its current (or latest) run.
 *
 * Performance note: Graph edges and node definitions are loaded at most once;
 * node run states are paginated summaries — never all historical attempts.
 */
export interface WorkflowView {
  /** The workflow definition reference. */
  workflowId: string;
  projectId: string;
  revision: number;
  label: string;

  /** Graph topology (loaded when includeGraph is true). */
  graph: {
    nodeIds: string[];
    edges: OperationEdge[];
    validation: GraphValidationResult;
  } | null;

  /** Current or latest run state (loaded when includeRunState is true). */
  currentRun: {
    runId: string;
    status: RunStatus;
    workflowStatus: "succeeded" | "partial_failed" | "failed" | "cancelled" | "waiting";
    revision: number;
    nodeStates: { nodeId: string; state: NodeRunState }[];
    summary: {
      totalNodes: number;
      succeededNodes: number;
      failedNodes: number;
      waitingNodes: number;
      runningNodes: number;
      blockedNodes: number;
    };
    createdAtMs: number;
    updatedAtMs: number;
  } | null;

  /** Actions available for the current user given the workflow state. */
  availableActions: WorkflowAction[];
}

/**
 * Detailed view of a single operation (node) in a workflow, including its
 * current attempt state, recent attempts, and results.
 */
export interface OperationView {
  operationId: string;
  nodeId: string;
  workflowId: string;
  projectId: string;

  /** Current state of this node in the workflow run. */
  state: NodeRunState;
  attemptCount: number;

  /** The latest attempt (full detail). */
  latestAttempt: OperationAttemptView | null;

  /** Recent attempts count (for summary). */
  recentAttemptCount: number;

  /** Compilation status and prompt revision info. */
  compilation: {
    status: "compiled" | "pending" | "stale" | "failed";
    promptRevisionId: string | null;
    errorMessage: string | null;
  };

  /** Execution errors from the latest failed attempt. */
  lastError: {
    code: string | null;
    message: string | null;
  };
}

/**
 * Full detail of a single operation attempt.
 */
export interface OperationAttemptView {
  attemptId: string;
  attempt: number;
  state: string;
  operationKey: string;
  frozenInput: Record<string, unknown>;
  outputRefs: string[];
  errorCode: string | null;
  errorMessage: string | null;
  taskId: string | null;
  remoteHandle: string | null;
  updatedAtMs: number;
}

/**
 * Summary view for a non-latest attempt in a paginated list.
 */
export interface OperationAttemptSummary {
  attemptId: string;
  attempt: number;
  state: string;
  errorCode: string | null;
  updatedAtMs: number;
}

export interface PaginatedAttempts {
  items: (OperationAttemptView | OperationAttemptSummary)[];
  nextCursor: string | null;
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Action availability logic
// ---------------------------------------------------------------------------

/**
 * Determine which actions a user can perform on a workflow given its current
 * state. This is a pure function — it does not check user permissions, only
 * state-based eligibility.
 */
export function getAvailableWorkflowActions(
  runStatus: RunStatus | null,
  workflowStatus: string | null,
): WorkflowAction[] {
  const actionSet = new Set<WorkflowAction>();

  // The graph is always viewable
  actionSet.add("view_graph");

  if (!runStatus) {
    // No run exists yet — can start
    actionSet.add("start");
    return [...actionSet];
  }

  actionSet.add("view_history");

  switch (runStatus) {
    case "planning":
    case "running":
      actionSet.add("pause");
      actionSet.add("cancel");
      break;
    case "paused":
      actionSet.add("resume");
      actionSet.add("cancel");
      break;
    case "completed":
      // Completed runs — no further control actions
      break;
    case "cancelled":
      // No control actions for already cancelled
      break;
    case "blocked":
      actionSet.add("cancel");
      break;
  }

  // retry_failed is available whenever the workflow has partial failures
  if (workflowStatus === "partial_failed") {
    actionSet.add("retry_failed");
  }

  return [...actionSet];
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

/**
 * Convert an event payload's stored edges to OperationEdge array.
 */
function parseEdgesFromPayload(payload: Record<string, unknown>): OperationEdge[] {
  const rawEdges = payload.edges;
  if (!Array.isArray(rawEdges)) return [];
  return rawEdges as OperationEdge[];
}

/**
 * Read graph snapshot from the latest run_started event for a workflow.
 */
function readLatestGraphSnapshot(
  db: MarkArtLandDb,
  workflowId: string,
  projectId: string,
): { nodeIds: string[]; edges: OperationEdge[] } | null {
  // Find production runs that match this workflow
  const runs = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.projectId, projectId), eq(productionRuns.planId, workflowId)))
    .orderBy(desc(productionRuns.createdAt))
    .limit(1)
    .all();

  const latest = runs[0];
  if (!latest) return null;

  const event = db
    .select()
    .from(productionEvents)
    .where(and(eq(productionEvents.runId, latest.id), eq(productionEvents.type, "run_started")))
    .get();

  if (!event) return null;
  const payload = event.payload as Record<string, unknown>;
  const nodeIds = (payload.nodeIds as string[]) ?? [];
  const edges = parseEdgesFromPayload(payload);
  if (nodeIds.length === 0) return null;
  return { nodeIds, edges };
}

// ---------------------------------------------------------------------------
// View functions (read-only)
// ---------------------------------------------------------------------------

/**
 * Get the unified workflow view including definition, graph, and current run
 * state with paginated node summaries.
 *
 * This is the primary read model for both the canvas and the traditional
 * workflow page (D-010). It never performs writes.
 */
export function getWorkflowView(db: MarkArtLandDb, input: unknown): ProductionResult<WorkflowView> {
  const parsed = GetWorkflowViewInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "invalid getWorkflowView input", {
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  // Find the latest run for this workflow
  const runs = db
    .select()
    .from(productionRuns)
    .where(
      and(eq(productionRuns.projectId, cmd.projectId), eq(productionRuns.planId, cmd.workflowId)),
    )
    .orderBy(desc(productionRuns.createdAt))
    .limit(1)
    .all();

  const latestRun = runs[0] ?? null;
  const definition = db
    .select()
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.id, cmd.workflowId),
        eq(workflowDefinitions.projectId, cmd.projectId),
      ),
    )
    .get();
  if (!definition && !latestRun)
    return productionError("reference_unavailable", "workflow not found");

  // Load graph from the run_started event of the latest run
  let graph: WorkflowView["graph"] = null;
  if (cmd.includeGraph && latestRun) {
    const snapshot = readLatestGraphSnapshot(db, cmd.workflowId, cmd.projectId);
    if (snapshot) {
      // Validate the graph (O(V+E) — performance target D-013)
      const nodeMap = new Map<string, OperationNode>();
      // We don't have full node definitions stored, so validation is limited
      const validation: GraphValidationResult = {
        valid: false,
        issues: [
          {
            code: "definition_snapshot_unavailable",
            message: "Historical run has no frozen node definitions; validation is unavailable",
          },
        ],
      };

      graph = {
        nodeIds: snapshot.nodeIds,
        edges: snapshot.edges,
        validation,
      };
    }
  }

  if (cmd.includeGraph && definition && !latestRun) {
    const rows = db
      .select()
      .from(operationNodeRevisions)
      .where(
        and(
          eq(operationNodeRevisions.projectId, cmd.projectId),
          eq(operationNodeRevisions.workflowId, cmd.workflowId),
        ),
      )
      .orderBy(desc(operationNodeRevisions.revision))
      .all();
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) if (!latest.has(row.operationId)) latest.set(row.operationId, row);
    const nodes = new Map<string, OperationNode>();
    for (const row of latest.values())
      if (row.state !== "archived")
        nodes.set(
          row.operationId,
          OperationNodeSchema.parse({
            id: row.operationId,
            revision: row.revision,
            workflowId: row.workflowId,
            category: row.category,
            kind: row.kind,
            label: row.label,
            description: row.description,
            ports: row.ports,
            maxAttempts: row.maxAttempts,
            when: row.when,
          }),
        );
    const edges = db
      .select()
      .from(operationEdges)
      .where(
        and(
          eq(operationEdges.projectId, cmd.projectId),
          eq(operationEdges.workflowId, cmd.workflowId),
        ),
      )
      .all()
      .map((row) =>
        OperationEdgeSchema.parse({
          id: row.id,
          type: row.type,
          sourceNodeId: row.sourceNodeId,
          sourcePortId: row.sourcePortId,
          targetNodeId: row.targetNodeId,
          targetPortId: row.targetPortId,
          condition: row.condition,
          ordinal: row.ordinal,
          label: row.label,
        }),
      );
    const nodeIds = [...nodes.keys()];
    graph = {
      nodeIds,
      edges,
      validation: validateOperationGraph(
        { workflowId: cmd.workflowId, revision: definition.revision, nodes: nodeIds, edges },
        nodes,
      ),
    };
  }

  // Build current run state
  let currentRun: WorkflowView["currentRun"] = null;
  if (cmd.includeRunState && latestRun) {
    const snapshot = readLatestGraphSnapshot(db, cmd.workflowId, cmd.projectId);
    if (snapshot) {
      const { nodeIds, edges } = snapshot;

      // Load operation states
      const ops = db
        .select()
        .from(productionOperations)
        .where(eq(productionOperations.runId, latestRun.id))
        .all();

      const operationStates = new Map<string, { state: string; attempt: number } | null>();
      for (const nodeId of nodeIds) {
        const nodeOps = ops
          .filter((op) => {
            const parsedKey = parseWorkflowNodeOperationKey(op.operationKey);
            return parsedKey?.nodeId === nodeId;
          })
          .sort((a, b) => b.attempt - a.attempt);
        operationStates.set(
          nodeId,
          nodeOps[0] ? { state: nodeOps[0].state, attempt: nodeOps[0].attempt } : null,
        );
      }

      const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);
      const leafIds = findLeafNodes(nodeIds, edges);
      const workflowStatus = computeWorkflowStatus(computedStates, leafIds);

      // Count nodes by state
      let succeededNodes = 0;
      let failedNodes = 0;
      let waitingNodes = 0;
      let runningNodes = 0;
      let blockedNodes = 0;
      const nodeStates: { nodeId: string; state: NodeRunState }[] = [];

      for (const nodeId of nodeIds) {
        const state = computedStates.get(nodeId) ?? "waiting_dependencies";
        nodeStates.push({ nodeId, state });
        switch (state) {
          case "succeeded":
            succeededNodes++;
            break;
          case "failed":
          case "exhausted":
          case "cancelled":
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
        }
      }

      currentRun = {
        runId: latestRun.id,
        status: latestRun.status as RunStatus,
        workflowStatus,
        revision: latestRun.revision,
        nodeStates,
        summary: {
          totalNodes: nodeIds.length,
          succeededNodes,
          failedNodes,
          waitingNodes,
          runningNodes,
          blockedNodes,
        },
        createdAtMs: latestRun.createdAt,
        updatedAtMs: latestRun.updatedAt,
      };
    }
  }

  // Determine available actions
  const availableActions = getAvailableWorkflowActions(
    currentRun?.status ?? null,
    currentRun?.workflowStatus ?? null,
  );

  return productionOk({
    workflowId: cmd.workflowId,
    projectId: cmd.projectId,
    revision: definition?.revision ?? latestRun?.planRevision ?? 0,
    label: definition?.label ?? "",
    graph,
    currentRun,
    availableActions,
  });
}

/**
 * Get the detailed view of a single operation (node) within a workflow run.
 *
 * Returns the node's current state, latest attempt details, compilation status,
 * and execution errors. Does not load all historical attempts — for that, use
 * listOperationAttempts.
 */
export function getOperationView(
  db: MarkArtLandDb,
  input: unknown,
): ProductionResult<OperationView> {
  const parsed = GetOperationViewInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "invalid getOperationView input", {
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  // Find production operations with this operationId in the operation key
  // The operationId is the nodeId in the workflow graph
  const ops = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.projectId, cmd.projectId),
        // Use LIKE to match workflow node operation keys containing this nodeId
        nodeKeyFilter(cmd.operationId),
      ),
    )
    .orderBy(
      desc(productionOperations.updatedAt),
      desc(productionOperations.attempt),
      desc(productionOperations.id),
    )
    .all();

  if (ops.length === 0) {
    return productionError("reference_unavailable", "operation not found in any workflow run", {
      details: { operationId: cmd.operationId },
    });
  }

  // Find the latest attempt
  const latestOp = ops[0];
  if (!latestOp) return productionError("reference_unavailable", "operation not found");
  const latestRun = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, latestOp.runId), eq(productionRuns.projectId, cmd.projectId)))
    .get();
  if (!latestRun) return productionError("reference_unavailable", "workflow run not found");

  // Map production operation state to NodeRunState
  const nodeRunState = mapOperationStateToNodeRunState(latestOp.state);

  // Build the latest attempt view
  const latestAttempt: OperationAttemptView = {
    attemptId: latestOp.id,
    attempt: latestOp.attempt,
    state: latestOp.state,
    operationKey: latestOp.operationKey,
    frozenInput: {},
    outputRefs: latestOp.outputRefs,
    errorCode: null,
    errorMessage: null,
    taskId: latestOp.taskId,
    remoteHandle: latestOp.remoteHandle,
    updatedAtMs: latestOp.updatedAt,
  };

  // Check for error events
  const errorEvents = db
    .select()
    .from(productionEvents)
    .where(
      and(
        eq(productionEvents.projectId, cmd.projectId),
        eq(productionEvents.operationId, latestOp.operationKey),
        eq(productionEvents.runId, latestOp.runId),
        eq(productionEvents.type, "operation_failed" as RunEventType),
      ),
    )
    .limit(1)
    .all();

  const errorPayload = errorEvents[0]?.payload as Record<string, unknown> | undefined;
  if (errorPayload) {
    latestAttempt.errorCode = (errorPayload.errorCode as string) ?? null;
    latestAttempt.errorMessage = (errorPayload.errorMessage as string) ?? null;
  }

  return productionOk({
    operationId: cmd.operationId,
    nodeId: cmd.operationId,
    workflowId: latestRun.planId,
    projectId: cmd.projectId,
    state: nodeRunState,
    attemptCount: latestOp.attempt,
    latestAttempt,
    recentAttemptCount: ops.length,
    compilation: {
      status: latestOp.snapshotRef ? "compiled" : "pending",
      promptRevisionId: latestOp.snapshotRef,
      errorMessage: latestAttempt.errorMessage,
    },
    lastError: {
      code: latestAttempt.errorCode,
      message: latestAttempt.errorMessage,
    },
  });
}

/**
 * Map a production operation state string to a NodeRunState.
 */
function mapOperationStateToNodeRunState(opState: string): NodeRunState {
  switch (opState) {
    case "registered":
    case "queued":
      return "ready";
    case "running":
      return "running";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "exhausted":
      return "exhausted";
    default:
      return "waiting_dependencies";
  }
}

/**
 * Get the full detail of a single operation attempt by its record ID.
 */
export function getOperationAttempt(
  db: MarkArtLandDb,
  input: unknown,
): ProductionResult<OperationAttemptView> {
  const parsed = GetOperationAttemptInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "invalid getOperationAttempt input", {
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  const op = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.id, cmd.attemptId),
        eq(productionOperations.projectId, cmd.projectId),
      ),
    )
    .get();

  if (!op || !parseWorkflowNodeOperationKey(op.operationKey)) {
    return productionError("reference_unavailable", "operation attempt not found", {
      details: { attemptId: cmd.attemptId },
    });
  }

  // Load associated error events
  const errorEvents = db
    .select()
    .from(productionEvents)
    .where(
      and(
        eq(productionEvents.projectId, cmd.projectId),
        eq(productionEvents.operationId, op.operationKey),
        eq(productionEvents.runId, op.runId),
        or(
          eq(productionEvents.type, "operation_failed" as RunEventType),
          eq(productionEvents.type, "operation_succeeded" as RunEventType),
        ),
      ),
    )
    .limit(5)
    .all();

  const errorPayload = errorEvents.find((e) => e.type === "operation_failed")?.payload as
    | Record<string, unknown>
    | undefined;

  return productionOk({
    attemptId: op.id,
    attempt: op.attempt,
    state: op.state,
    operationKey: op.operationKey,
    frozenInput: {},
    outputRefs: op.outputRefs,
    errorCode: (errorPayload?.errorCode as string) ?? null,
    errorMessage: (errorPayload?.errorMessage as string) ?? null,
    taskId: op.taskId,
    remoteHandle: op.remoteHandle,
    updatedAtMs: op.updatedAt,
  });
}

/**
 * List operation attempts with cursor-based pagination.
 *
 * Returns full detail only for the latest attempt; all other returned items
 * are summaries. The cursor is the `updatedAt` timestamp of the last returned
 * record (with the record `id` as tiebreaker).
 *
 * Performance (D-013):
 * - Returns at most `limit` items (default 20, max 100)
 * - Never loads all historical attempts into memory
 */
export function listOperationAttempts(
  db: MarkArtLandDb,
  input: unknown,
): ProductionResult<PaginatedAttempts> {
  const parsed = ListOperationAttemptsInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "invalid listOperationAttempts input", {
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  const limit = cmd.limit;
  const filters = [
    eq(productionOperations.projectId, cmd.projectId),
    nodeKeyFilter(cmd.operationId),
  ];
  if (cmd.cursor) {
    const match = /^(\d+)_(.+)$/.exec(cmd.cursor);
    if (!match || !match[2] || !Number.isSafeInteger(Number(match[1])))
      return productionError("invalid_input", "invalid attempt cursor");
    const cursorFilter = or(
      lt(productionOperations.updatedAt, Number(match[1])),
      and(
        eq(productionOperations.updatedAt, Number(match[1])),
        lt(productionOperations.id, match[2]),
      ),
    );
    if (cursorFilter) filters.push(cursorFilter);
  }
  const query = db
    .select()
    .from(productionOperations)
    .where(and(...filters));

  const ops = query
    .orderBy(desc(productionOperations.updatedAt), desc(productionOperations.id))
    .limit(limit + 1) // Fetch one extra to determine if there are more
    .all();

  // Determine if there's a next page
  const hasMore = ops.length > limit;
  const items = ops.slice(0, limit);

  // Find the latest attempt overall (highest attempt number)
  const latestAttemptNum = items.reduce((max, op) => Math.max(max, op.attempt), 0);

  // Build response items: full detail for latest, summary for others
  const resultItems: (OperationAttemptView | OperationAttemptSummary)[] = items.map((op) => {
    if (op.attempt === latestAttemptNum) {
      return {
        attemptId: op.id,
        attempt: op.attempt,
        state: op.state,
        operationKey: op.operationKey,
        frozenInput: {},
        outputRefs: op.outputRefs,
        errorCode: null,
        errorMessage: null,
        taskId: op.taskId,
        remoteHandle: op.remoteHandle,
        updatedAtMs: op.updatedAt,
      } satisfies OperationAttemptView;
    }
    return {
      attemptId: op.id,
      attempt: op.attempt,
      state: op.state,
      errorCode: null,
      updatedAtMs: op.updatedAt,
    } satisfies OperationAttemptSummary;
  });

  // Compute next cursor from the last item
  let nextCursor: string | null = null;
  const lastItem = items[items.length - 1];
  if (hasMore && lastItem) {
    nextCursor = `${lastItem.updatedAt}_${lastItem.id}`;
  }

  // Get total count (capped for performance)
  const totalCountResult = db
    .select({ count: sql<number>`COUNT(*)` })
    .from(productionOperations)
    .where(and(eq(productionOperations.projectId, cmd.projectId), nodeKeyFilter(cmd.operationId)))
    .get();

  return productionOk({
    items: resultItems,
    nextCursor,
    totalCount: totalCountResult?.count ?? 0,
  });
}

/**
 * Cache invalidation helper — returns the set of ProjectChange events that
 * should trigger a workflow view cache invalidation.
 *
 * This is a pure projection function. It does not emit events or perform
 * mutations.
 */
export function getWorkflowViewInvalidationChanges(
  workflowId: string,
  projectId: string,
): ProjectChange[] {
  return [
    {
      domain: "tasks" as const,
      projectId,
      objectId: workflowId,
    },
  ];
}
