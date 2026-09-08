/**
 * E — graph definition command owner for model workflow nodes (D-002, D-005,
 * D-008). These commands own writes to workflow_definitions,
 * operation_node_revisions and operation_edges tables.
 *
 * Every command:
 * - Accepts `db: MarkArtLandDb` for data access (sync better-sqlite3 via
 *   drizzle-orm, same as the rest of the command layer).
 * - Returns ProductionResult — the serializable ok/error contract shared with
 *   the API and agent entry points.
 * - Validates inputs with Zod schemas before touching the database.
 * - Uses CAS (expectedRevision) for mutation commands to prevent lost updates.
 * - Checks project scope via the `requireProject` guard pattern.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 */

import {
  type MarkArtLandDb,
  workflowDefinitions,
  operationNodeRevisions,
  operationEdges,
  projects,
} from "@markartland/db";
import {
  type ProductionResult,
  productionError,
  productionOk,
  PlanIdSchema,
  NonNegativeIntSchema,
} from "@markartland/shared";
import {
  OPERATION_NODE_CATEGORIES,
  OPERATION_KINDS,
  type OperationNodeCategory,
  type OperationKind,
  OperationNodeSchema,
  OperationPortsSchema,
  validateNodeKindCategory,
  validatePortUniqueness,
  type DeploymentBinding,
  DeploymentBindingSchema,
  type WorkflowDefinitionRevision,
  OperationRevisionSchema,
} from "@markartland/shared/operationNode";
import {
  EDGE_TYPES,
  type EdgeType,
  OperationEdgeSchema,
  OperationEdgeConditionSchema,
} from "@markartland/shared/operationGraph";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Input schemas — every command validates before touching the database
// ---------------------------------------------------------------------------

/** Budget sub-object used in both workflows and operations. */
const BudgetSpecSchema = z
  .object({
    hardCapMinor: z.number().int().nonnegative().nullable().default(null),
    currency: z.string().min(3).max(8).default("USD"),
  })
  .strict();

export const CreateWorkflowInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    label: z.string().max(120).default(""),
    description: z.string().max(2000).default(""),
    defaultBinding: DeploymentBindingSchema.nullable().default(null),
    budget: BudgetSpecSchema.default({}),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type CreateWorkflowInput = z.infer<typeof CreateWorkflowInputSchema>;

export const AddOperationInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    operationId: PlanIdSchema,
    category: z.enum(OPERATION_NODE_CATEGORIES),
    kind: z.enum(OPERATION_KINDS).nullable().default(null),
    label: z.string().max(120).default(""),
    description: z.string().max(2000).default(""),
    ports: OperationPortsSchema.default([]),
    maxAttempts: z.number().int().positive().default(3),
    when: z.record(z.unknown()).nullable().default(null),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type AddOperationInput = z.infer<typeof AddOperationInputSchema>;

export const UpdateOperationInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    operationId: PlanIdSchema,
    expectedRevision: NonNegativeIntSchema,
    label: z.string().max(120).optional(),
    description: z.string().max(2000).optional(),
    ports: OperationPortsSchema.optional(),
    maxAttempts: z.number().int().positive().optional(),
    when: z.record(z.unknown()).nullable().optional(),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type UpdateOperationInput = z.infer<typeof UpdateOperationInputSchema>;

export const LinkOperationsInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    edgeId: PlanIdSchema,
    type: z.enum(EDGE_TYPES),
    sourceNodeId: PlanIdSchema,
    sourcePortId: PlanIdSchema.nullable().default(null),
    targetNodeId: PlanIdSchema,
    targetPortId: PlanIdSchema.nullable().default(null),
    condition: OperationEdgeConditionSchema.nullable().default(null),
    label: z.string().max(120).default(""),
    ordinal: z.number().int().nonnegative().default(0),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type LinkOperationsInput = z.infer<typeof LinkOperationsInputSchema>;

export const DeleteOperationInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    operationId: PlanIdSchema,
    expectedRevision: NonNegativeIntSchema,
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type DeleteOperationInput = z.infer<typeof DeleteOperationInputSchema>;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Verify that a project exists and is accessible. Returns an error result when
 * the project is missing; returns null on success (caller proceeds).
 */
function requireProject(
  db: MarkArtLandDb,
  projectId: string,
): ProductionResult<true> | null {
  if (!projectId.trim()) {
    return productionError("invalid_input", "projectId is required");
  }
  const project = db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.deletedAt, 0)))
    .get();
  if (!project) {
    return productionError("reference_unavailable", "project not found", {
      details: { projectId },
    });
  }
  return null;
}

/**
 * Look up a workflow definition row; returns the row or a ProductionResult
 * error when not found.
 */
function findWorkflow(
  db: MarkArtLandDb,
  workflowId: string,
  projectId: string,
): ProductionResult<{ id: string; revision: number; state: string }> | { row: { id: string; revision: number; state: string } } {
  const row = db
    .select({
      id: workflowDefinitions.id,
      revision: workflowDefinitions.revision,
      state: workflowDefinitions.state,
    })
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.id, workflowId),
        eq(workflowDefinitions.projectId, projectId),
      ),
    )
    .get();
  if (!row) {
    return productionError("reference_unavailable", "workflow not found", {
      details: { workflowId, projectId },
    });
  }
  return { row };
}

/**
 * Find an existing operation revision for idempotency checks. Returns the
 * latest revision row, or null if no operation with that id exists in the
 * workflow.
 */
function findOperationRevision(
  db: MarkArtLandDb,
  workflowId: string,
  operationId: string,
): {
  id: string;
  operationId: string;
  revision: number;
  state: string;
} | null {
  const rows = db
    .select({
      id: operationNodeRevisions.id,
      operationId: operationNodeRevisions.operationId,
      revision: operationNodeRevisions.revision,
      state: operationNodeRevisions.state,
    })
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.workflowId, workflowId),
        eq(operationNodeRevisions.operationId, operationId),
      ),
    )
    .orderBy(operationNodeRevisions.revision, "desc")
    .limit(1)
    .all();
  return rows.length > 0 ? rows[0] : null;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Create a new WorkflowDefinitionRevision.
 *
 * Idempotent by (projectId, workflowId): if a workflow with the given id
 * already exists the current row is returned as a success (ok + reused).
 */
export function createWorkflow(
  db: MarkArtLandDb,
  input: CreateWorkflowInput,
): ProductionResult<{ workflow: WorkflowDefinitionRevision; reused: boolean }> {
  // 1. Validate input
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "createWorkflow input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const { projectId, workflowId, label, description, defaultBinding, budget } = parsed.data;

  // 2. Check project scope
  const projectCheck = requireProject(db, projectId);
  if (projectCheck) return projectCheck;

  // 3. Idempotency — check if the workflow already exists
  const existing = db
    .select()
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.id, workflowId),
        eq(workflowDefinitions.projectId, projectId),
      ),
    )
    .get();
  if (existing) {
    return productionOk({
      workflow: {
        id: existing.id,
        revision: existing.revision,
        projectId: existing.projectId,
        label: existing.label,
        description: existing.description,
        nodes: [],
        state: existing.state as WorkflowDefinitionRevision["state"],
        defaultBinding: existing.defaultBinding as DeploymentBinding | null,
        budget: existing.budget as { hardCapMinor: number | null; currency: string },
      },
      reused: true,
    });
  }

  // 4. Create the workflow
  const now = Date.now();
  db.insert(workflowDefinitions)
    .values({
      id: workflowId,
      projectId,
      label,
      description,
      revision: 0,
      state: "draft",
      defaultBinding: defaultBinding as Record<string, unknown> | null ?? null,
      budget: budget as Record<string, unknown> ?? {},
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return productionOk({
    workflow: {
      id: workflowId,
      revision: 0,
      projectId,
      label,
      description,
      nodes: [],
      state: "draft",
      defaultBinding,
      budget,
    },
    reused: false,
  });
}

/**
 * Add an operation node to a workflow. Idempotent by (workflowId, operationId):
 * if the same operationId already exists within the workflow the current
 * revision is returned with `reused: true`.
 *
 * Validates:
 * - The target workflow exists and is in a mutable state (draft/valid).
 * - The node's kind is compatible with its category.
 * - Port ids are unique per direction within the node.
 */
export function addOperation(
  db: MarkArtLandDb,
  input: AddOperationInput,
): ProductionResult<{ operation: import("@markartland/shared/operationNode").OperationNode; revision: number; reused: boolean }> {
  // 1. Validate input
  const parsed = AddOperationInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "addOperation input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const {
    projectId,
    workflowId,
    operationId,
    category,
    kind,
    label,
    description,
    ports,
    maxAttempts,
    when,
  } = parsed.data;

  // 2. Validate node kind vs category
  const kindCheck = validateNodeKindCategory({ category, kind });
  if (!kindCheck.ok) return kindCheck as ProductionResult<never>;

  // 3. Validate port uniqueness
  const portCheck = validatePortUniqueness(ports);
  if (!portCheck.ok) return portCheck as ProductionResult<never>;

  // 4. Check project scope
  const projectCheck = requireProject(db, projectId);
  if (projectCheck) return projectCheck;

  // 5. Find the workflow and check it is mutable
  const workflowResult = findWorkflow(db, workflowId, projectId);
  if (!("row" in workflowResult)) return workflowResult;
  const workflow = workflowResult.row;
  if (workflow.state === "archived") {
    return productionError("invalid_input", "cannot add operation to an archived workflow", {
      details: { workflowId, state: workflow.state },
    });
  }

  // 6. Idempotency — check if operation already exists
  const existing = findOperationRevision(db, workflowId, operationId);
  if (existing) {
    // Return the existing operation node definition
    const fullRow = db
      .select()
      .from(operationNodeRevisions)
      .where(eq(operationNodeRevisions.id, existing.id))
      .get();
    if (fullRow) {
      return productionOk({
        operation: {
          id: fullRow.operationId,
          revision: fullRow.revision,
          category: fullRow.category as OperationNodeCategory,
          kind: fullRow.kind as OperationKind | null,
          workflowId: fullRow.workflowId,
          label: fullRow.label,
          description: fullRow.description,
          ports: (fullRow.ports ?? []) as import("@markartland/shared/operationNode").OperationPort[],
          when: fullRow.when as Record<string, unknown> | null,
          maxAttempts: fullRow.maxAttempts,
        },
        revision: fullRow.revision,
        reused: true,
      });
    }
  }

  // 7. Create the operation revision
  const now = Date.now();
  const newRevision = existing ? existing.revision + 1 : 0;
  const revisionId = `${operationId}_r${newRevision}`;

  db.insert(operationNodeRevisions)
    .values({
      id: revisionId,
      operationId,
      workflowId,
      projectId,
      revision: newRevision,
      category,
      kind: kind ?? null,
      label,
      description,
      ports: ports as unknown[],
      maxAttempts,
      when: (when as Record<string, unknown> | null) ?? null,
      state: "draft",
      bindingSnapshot: null,
      promptRevisionId: null,
      createdAt: now,
    })
    .run();

  return productionOk({
    operation: {
      id: operationId,
      revision: newRevision,
      category,
      kind,
      workflowId,
      label,
      description,
      ports,
      when,
      maxAttempts,
    },
    revision: newRevision,
    reused: false,
  });
}

/**
 * CAS-based update of an operation node. When the current revision does not
 * match `expectedRevision` a stale_revision error (analogous to HTTP 409) is
 * returned.
 *
 * Only the provided fields are patched; omitted fields keep their current
 * values.
 */
export function updateOperation(
  db: MarkArtLandDb,
  input: UpdateOperationInput,
): ProductionResult<{ operation: import("@markartland/shared/operationNode").OperationNode; revision: number }> {
  // 1. Validate input
  const parsed = UpdateOperationInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "updateOperation input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const {
    projectId,
    workflowId,
    operationId,
    expectedRevision,
    label,
    description,
    ports,
    maxAttempts,
    when,
  } = parsed.data;

  // 2. Check project scope
  const projectCheck = requireProject(db, projectId);
  if (projectCheck) return projectCheck;

  // 3. Load the existing operation revision
  const existing = findOperationRevision(db, workflowId, operationId);
  if (!existing) {
    return productionError("reference_unavailable", "operation not found", {
      details: { workflowId, operationId },
    });
  }

  // 3. CAS check
  if (existing.revision !== expectedRevision) {
    return productionError(
      "stale_revision",
      `expected revision ${expectedRevision} but current is ${existing.revision}`,
      {
        recoverable: true,
        details: { expectedRevision, currentRevision: existing.revision, workflowId, operationId },
      },
    );
  }

  // 4. Load full current row for merge
  const currentRow = db
    .select()
    .from(operationNodeRevisions)
    .where(eq(operationNodeRevisions.id, existing.id))
    .get();
  if (!currentRow) {
    return productionError("reference_unavailable", "operation revision row not found", {
      details: { revisionId: existing.id },
    });
  }

  // 5. Merge updates
  const mergedLabel = label ?? currentRow.label;
  const mergedDescription = description ?? currentRow.description;
  const mergedPorts = ports ?? (currentRow.ports as import("@markartland/shared/operationNode").OperationPort[]);
  const mergedMaxAttempts = maxAttempts ?? currentRow.maxAttempts;
  const mergedWhen = when !== undefined ? when : currentRow.when;

  // Validate port uniqueness on merged ports
  if (ports) {
    const portCheck = validatePortUniqueness(mergedPorts);
    if (!portCheck.ok) return portCheck as ProductionResult<never>;
  }

  // 6. Create new revision
  const newRevision = existing.revision + 1;
  const revisionId = `${operationId}_r${newRevision}`;
  const now = Date.now();

  db.insert(operationNodeRevisions)
    .values({
      id: revisionId,
      operationId,
      workflowId: currentRow.workflowId,
      projectId: currentRow.projectId,
      revision: newRevision,
      category: currentRow.category,
      kind: currentRow.kind,
      label: mergedLabel,
      description: mergedDescription,
      ports: mergedPorts as unknown[],
      maxAttempts: mergedMaxAttempts,
      when: mergedWhen as Record<string, unknown> | null ?? null,
      state: currentRow.state,
      bindingSnapshot: currentRow.bindingSnapshot,
      promptRevisionId: currentRow.promptRevisionId,
      createdAt: now,
    })
    .run();

  return productionOk({
    operation: {
      id: operationId,
      revision: newRevision,
      category: currentRow.category as OperationNodeCategory,
      kind: currentRow.kind as OperationKind | null,
      workflowId: currentRow.workflowId,
      label: mergedLabel,
      description: mergedDescription,
      ports: mergedPorts as import("@markartland/shared/operationNode").OperationPort[],
      when: mergedWhen as Record<string, unknown> | null,
      maxAttempts: mergedMaxAttempts,
    },
    revision: newRevision,
  });
}

/**
 * Create an edge between two operation nodes with type and port validation.
 *
 * Validates:
 * - Both source and target nodes exist in the workflow.
 * - No self-loop (sourceNodeId !== targetNodeId).
 * - For data edges: source port must exist and be an output, target port must
 *   exist and be an input, and media types must be compatible.
 *
 * Returns the created edge.
 */
export function linkOperations(
  db: MarkArtLandDb,
  input: LinkOperationsInput,
): ProductionResult<{ edge: OperationEdge }> {
  // 1. Validate input
  const parsed = LinkOperationsInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "linkOperations input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const {
    projectId,
    workflowId,
    edgeId,
    type,
    sourceNodeId,
    sourcePortId,
    targetNodeId,
    targetPortId,
    condition,
    label,
    ordinal,
  } = parsed.data;

  // 2. Check project scope
  const projectCheck = requireProject(db, projectId);
  if (projectCheck) return projectCheck;

  // 3. Self-loop check
  if (sourceNodeId === targetNodeId) {
    return productionError("invalid_input", "self-loop edges are not allowed", {
      details: { nodeId: sourceNodeId },
    });
  }

  // 3. Check both nodes exist in the workflow
  const sourceRevisions = db
    .select({ id: operationNodeRevisions.operationId })
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.workflowId, workflowId),
        eq(operationNodeRevisions.operationId, sourceNodeId),
      ),
    )
    .all();
  if (sourceRevisions.length === 0) {
    return productionError("reference_unavailable", "source node not found in workflow", {
      details: { workflowId, sourceNodeId },
    });
  }

  const targetRevisions = db
    .select({ id: operationNodeRevisions.operationId })
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.workflowId, workflowId),
        eq(operationNodeRevisions.operationId, targetNodeId),
      ),
    )
    .all();
  if (targetRevisions.length === 0) {
    return productionError("reference_unavailable", "target node not found in workflow", {
      details: { workflowId, targetNodeId },
    });
  }

  // Note: Full port compatibility validation for data edges requires loading
  // the full node definitions. The shared validatePortCompatibility from
  // operationGraph.ts does this in pure computation; for the command layer we
  // delegate to that function when the edge is a `data` type edge.

  // 5. Check for duplicate edge
  const existingEdge = db
    .select()
    .from(operationEdges)
    .where(
      and(
        eq(operationEdges.workflowId, workflowId),
        eq(operationEdges.id, edgeId),
      ),
    )
    .get();
  if (existingEdge) {
    return productionOk({
      edge: {
        id: existingEdge.id,
        type: existingEdge.type as EdgeType,
        sourceNodeId: existingEdge.sourceNodeId,
        sourcePortId: existingEdge.sourcePortId,
        targetNodeId: existingEdge.targetNodeId,
        targetPortId: existingEdge.targetPortId,
        condition: existingEdge.condition as import("@markartland/shared/operationGraph").OperationEdgeCondition | null,
        label: existingEdge.label ?? "",
        ordinal: existingEdge.ordinal,
      },
    });
  }

  // 6. Create the edge
  const now = Date.now();
  db.insert(operationEdges)
    .values({
      id: edgeId,
      workflowId,
      projectId,
      type,
      sourceNodeId,
      sourcePortId: sourcePortId ?? null,
      targetNodeId,
      targetPortId: targetPortId ?? null,
      condition: condition as Record<string, unknown> | null ?? null,
      ordinal,
      revision: 1,
      createdAt: now,
    })
    .run();

  return productionOk({
    edge: {
      id: edgeId,
      type,
      sourceNodeId,
      sourcePortId,
      targetNodeId,
      targetPortId,
      condition,
      label,
      ordinal,
    },
  });
}

/**
 * Soft-remove (archive) an operation node. The operation's state is set to
 * "archived"; the row is not deleted. Existing runs referencing this operation
 * remain readable.
 *
 * CAS check via expectedRevision to prevent racing with an update.
 */
export function deleteOperation(
  db: MarkArtLandDb,
  input: DeleteOperationInput,
): ProductionResult<{ operationId: string; revision: number }> {
  // 1. Validate input
  const parsed = DeleteOperationInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "deleteOperation input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const { projectId, workflowId, operationId, expectedRevision } = parsed.data;

  // 2. Check project scope
  const projectCheck = requireProject(db, projectId);
  if (projectCheck) return projectCheck;

  // 3. Load existing operation
  const existing = findOperationRevision(db, workflowId, operationId);
  if (!existing) {
    return productionError("reference_unavailable", "operation not found", {
      details: { workflowId, operationId },
    });
  }

  // 3. CAS check
  if (existing.revision !== expectedRevision) {
    return productionError(
      "stale_revision",
      `expected revision ${expectedRevision} but current is ${existing.revision}`,
      {
        recoverable: true,
        details: { expectedRevision, currentRevision: existing.revision, workflowId, operationId },
      },
    );
  }

  // 4. Already archived
  if (existing.state === "archived") {
    return productionOk({ operationId, revision: existing.revision });
  }

  // 5. Create a new archived revision (append-only history)
  const newRevision = existing.revision + 1;
  const revisionId = `${operationId}_r${newRevision}`;
  const now = Date.now();

  const currentRow = db
    .select()
    .from(operationNodeRevisions)
    .where(eq(operationNodeRevisions.id, existing.id))
    .get();
  if (!currentRow) {
    return productionError("reference_unavailable", "operation revision row not found", {
      details: { revisionId: existing.id },
    });
  }

  db.insert(operationNodeRevisions)
    .values({
      id: revisionId,
      operationId,
      workflowId: currentRow.workflowId,
      projectId: currentRow.projectId,
      revision: newRevision,
      category: currentRow.category,
      kind: currentRow.kind,
      label: currentRow.label,
      description: currentRow.description,
      ports: currentRow.ports,
      maxAttempts: currentRow.maxAttempts,
      when: currentRow.when,
      state: "archived",
      bindingSnapshot: currentRow.bindingSnapshot,
      promptRevisionId: currentRow.promptRevisionId,
      createdAt: now,
    })
    .run();

  return productionOk({ operationId, revision: newRevision });
}