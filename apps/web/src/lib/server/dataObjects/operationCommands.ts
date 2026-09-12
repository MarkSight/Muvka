import { createHash } from "node:crypto";
import { operationCommandReceipts } from "@markartland/db";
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
 * Extended in E04 with:
 * - Note node category support (free-floating annotations, no execution edges)
 * - Native audio+video operation kinds (video.generate.native, audio.reference)
 * - Legacy-only kind enforcement (TTS, lipsync blocked for new graphs)
 * - legacyOnly flag stored on node revisions for backward compatibility
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import {
  type MarkArtLandDb,
  operationEdges,
  operationNodeRevisions,
  projects,
  workflowDefinitions,
} from "@markartland/db";
import {
  NonNegativeIntSchema,
  PlanIdSchema,
  type ProductionResult,
  newId,
  productionError,
  productionOk,
} from "@markartland/shared";
import {
  EDGE_TYPES,
  type EdgeType,
  type OperationEdge,
  OperationEdgeConditionSchema,
  OperationEdgeSchema,
  validateOperationGraph,
} from "@markartland/shared/operationGraph";
import {
  type DeploymentBinding,
  DeploymentBindingSchema,
  LEGACY_ONLY_KINDS,
  OPERATION_KINDS,
  OPERATION_NODE_CATEGORIES,
  type OperationKind,
  type OperationNode,
  type OperationNodeCategory,
  OperationNodeSchema,
  OperationPortsSchema,
  OperationRevisionSchema,
  type WorkflowDefinitionRevision,
  isLegacyOnlyKind,
  validateNodeKindCategory,
  validatePortUniqueness,
} from "@markartland/shared/operationNode";
import { and, desc, eq } from "drizzle-orm";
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
export type CreateWorkflowInput = z.input<typeof CreateWorkflowInputSchema>;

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
    /** When true, this operation kind is restricted to legacy/historical use.
     * New graphs should not create nodes with legacyOnly=true. */
    legacyOnly: z.boolean().default(false),
    when: z.record(z.unknown()).nullable().default(null),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type AddOperationInput = z.input<typeof AddOperationInputSchema>;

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
    /** When true, this operation kind is restricted to legacy/historical use. */
    legacyOnly: z.boolean().optional(),
    when: z.record(z.unknown()).nullable().optional(),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type UpdateOperationInput = z.input<typeof UpdateOperationInputSchema>;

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
export type LinkOperationsInput = z.input<typeof LinkOperationsInputSchema>;

export const DeleteOperationInputSchema = z
  .object({
    projectId: PlanIdSchema,
    workflowId: PlanIdSchema,
    operationId: PlanIdSchema,
    expectedRevision: NonNegativeIntSchema,
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type DeleteOperationInput = z.input<typeof DeleteOperationInputSchema>;

type QueryDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;
// 项目身份由认证入口建立；命令还必须验证所有引用都属于该项目。
function projectExists(db: QueryDb, projectId: string) {
  return db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.deletedAt, 0)))
    .get();
}
function workflowRow(db: QueryDb, projectId: string, workflowId: string) {
  if (!projectExists(db, projectId)) return undefined;
  return db
    .select()
    .from(workflowDefinitions)
    .where(
      and(eq(workflowDefinitions.id, workflowId), eq(workflowDefinitions.projectId, projectId)),
    )
    .get();
}
function latestRows(db: QueryDb, projectId: string, workflowId: string) {
  const rows = db
    .select()
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.projectId, projectId),
        eq(operationNodeRevisions.workflowId, workflowId),
      ),
    )
    .orderBy(desc(operationNodeRevisions.revision))
    .all();
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.operationId)) latest.set(row.operationId, row);
  return latest;
}
function nodeFromRow(row: typeof operationNodeRevisions.$inferSelect): OperationNode {
  return OperationNodeSchema.parse({
    id: row.operationId,
    revision: row.revision,
    category: row.category,
    kind: row.kind,
    workflowId: row.workflowId,
    label: row.label,
    description: row.description,
    ports: row.ports,
    when: row.when,
    maxAttempts: row.maxAttempts,
    legacyOnly: row.legacyOnly,
  });
}
function edgesFor(db: QueryDb, projectId: string, workflowId: string): OperationEdge[] {
  return db
    .select()
    .from(operationEdges)
    .where(and(eq(operationEdges.projectId, projectId), eq(operationEdges.workflowId, workflowId)))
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
        label: row.label,
        ordinal: row.ordinal,
      }),
    );
}
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aa = a as Record<string, unknown>;
    const bb = b as Record<string, unknown>;
    return (
      Object.keys(aa).length === Object.keys(bb).length &&
      Object.keys(aa).every((k) => Object.hasOwn(bb, k) && same(aa[k], bb[k]))
    );
  }
  return false;
}
function touchWorkflow(db: QueryDb, workflow: typeof workflowDefinitions.$inferSelect) {
  db.update(workflowDefinitions)
    .set({ revision: workflow.revision + 1, updatedAt: Date.now(), state: "draft" })
    .where(
      and(
        eq(workflowDefinitions.id, workflow.id),
        eq(workflowDefinitions.revision, workflow.revision),
      ),
    )
    .run();
}
function validateGraph(
  db: QueryDb,
  projectId: string,
  workflowId: string,
  replacement?: OperationNode,
  addedEdge?: OperationEdge,
) {
  const rows = latestRows(db, projectId, workflowId);
  const nodes = new Map(
    [...rows.values()]
      .filter((r) => r.state !== "archived")
      .map((r) => [r.operationId, nodeFromRow(r)]),
  );
  if (replacement) nodes.set(replacement.id, replacement);
  const edges = edgesFor(db, projectId, workflowId);
  if (addedEdge) edges.push(addedEdge);
  return validateOperationGraph(
    { workflowId, revision: 0, nodes: [...nodes.keys()], edges },
    nodes,
  );
}
function invalid(message: string) {
  return productionError<never>("invalid_input", message);
}
function missing() {
  return productionError<never>(
    "reference_unavailable",
    "workflow or operation not found in project",
  );
}

function createWorkflowCommand(
  db: MarkArtLandDb,
  input: CreateWorkflowInput,
): ProductionResult<{ workflow: WorkflowDefinitionRevision; reused: boolean }> {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid workflow input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    if (!projectExists(tx, cmd.projectId)) return missing();
    const existing = tx
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, cmd.workflowId))
      .get();
    if (
      existing &&
      (existing.projectId !== cmd.projectId ||
        !same(
          [existing.label, existing.description, existing.defaultBinding, existing.budget],
          [cmd.label, cmd.description, cmd.defaultBinding, cmd.budget],
        ))
    )
      return productionError("stale_revision", "workflow identity already has different content");
    if (!existing)
      tx.insert(workflowDefinitions)
        .values({
          id: cmd.workflowId,
          projectId: cmd.projectId,
          label: cmd.label,
          description: cmd.description,
          defaultBinding: cmd.defaultBinding,
          budget: cmd.budget,
          revision: 0,
          state: "draft",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
    const row = existing ?? workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!row) return missing();
    return productionOk({
      workflow: {
        id: row.id,
        projectId: row.projectId,
        revision: row.revision,
        label: row.label,
        description: row.description,
        state: row.state as WorkflowDefinitionRevision["state"],
        defaultBinding: row.defaultBinding as DeploymentBinding | null,
        budget: row.budget as WorkflowDefinitionRevision["budget"],
        nodes: [...latestRows(tx, cmd.projectId, cmd.workflowId).values()]
          .filter((r) => r.state !== "archived")
          .map((r) => r.operationId),
      },
      reused: !!existing,
    });
  });
}
function addOperationCommand(
  db: MarkArtLandDb,
  input: AddOperationInput,
): ProductionResult<{ operation: OperationNode; revision: number; reused: boolean }> {
  const parsed = AddOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid operation input");
  const cmd = parsed.data;
  const kindCheck = validateNodeKindCategory(cmd);
  if (!kindCheck.ok) return kindCheck;
  const portCheck = validatePortUniqueness(cmd.ports);
  if (!portCheck.ok) return portCheck;

  // Legacy-only kind enforcement: new graphs must not create nodes with
  // kinds that are restricted to legacy/historical use. The caller can
  // set legacyOnly=true for backward-compatible imports.
  if (cmd.kind && isLegacyOnlyKind(cmd.kind) && !cmd.legacyOnly) {
    return productionError(
      "invalid_input",
      `Operation kind "${cmd.kind}" is restricted to legacy/historical use. New graphs must not create TTS or lipsync nodes. Use native audio+video generation instead.`,
    );
  }

  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const node = OperationNodeSchema.parse({
      id: cmd.operationId,
      revision: 0,
      category: cmd.category,
      kind: cmd.kind,
      workflowId: cmd.workflowId,
      label: cmd.label,
      description: cmd.description,
      ports: cmd.ports,
      maxAttempts: cmd.maxAttempts,
      legacyOnly: cmd.legacyOnly,
      when: cmd.when,
    });
    const existing = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (existing) {
      const old = nodeFromRow(existing);
      if (existing.state === "archived" || !same({ ...old, revision: 0 }, node))
        return productionError(
          "stale_revision",
          "operation identity already has different content",
        );
      return productionOk({ operation: old, revision: old.revision, reused: true });
    }
    tx.insert(operationNodeRevisions)
      .values({
        id: newId("onr"),
        operationId: cmd.operationId,
        workflowId: cmd.workflowId,
        projectId: cmd.projectId,
        revision: 0,
        category: cmd.category,
        kind: cmd.kind,
        label: cmd.label,
        description: cmd.description,
        ports: cmd.ports,
        maxAttempts: cmd.maxAttempts,
        legacyOnly: cmd.legacyOnly,
        when: cmd.when,
        state: "draft",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operation: node, revision: 0, reused: false });
  });
}
function updateOperationCommand(
  db: MarkArtLandDb,
  input: UpdateOperationInput,
): ProductionResult<{ operation: OperationNode; revision: number }> {
  const parsed = UpdateOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid operation update");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const row = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (!row) return missing();
    if (row.state === "archived") return invalid("operation is archived");
    if (row.revision !== cmd.expectedRevision)
      return productionError("stale_revision", "operation revision changed");
    const node = nodeFromRow(row);
    const merged = {
      ...node,
      revision: row.revision + 1,
      label: cmd.label ?? node.label,
      description: cmd.description ?? node.description,
      ports: cmd.ports ?? node.ports,
      maxAttempts: cmd.maxAttempts ?? node.maxAttempts,
      legacyOnly: cmd.legacyOnly ?? node.legacyOnly,
      when: cmd.when === undefined ? node.when : cmd.when,
    };
    const check = validatePortUniqueness(merged.ports);
    if (!check.ok) return check;
    const graph = validateGraph(tx, cmd.projectId, cmd.workflowId, merged);
    if (!graph.valid) return invalid(graph.issues.map((i) => i.code).join(","));
    tx.insert(operationNodeRevisions)
      .values({
        ...row,
        id: newId("onr"),
        revision: merged.revision,
        label: merged.label,
        description: merged.description,
        ports: merged.ports,
        maxAttempts: merged.maxAttempts,
        when: merged.when,
        state: "draft",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operation: merged, revision: merged.revision });
  });
}
function linkOperationsCommand(
  db: MarkArtLandDb,
  input: LinkOperationsInput,
): ProductionResult<{ edge: OperationEdge }> {
  const parsed = LinkOperationsInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid edge input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const edge = OperationEdgeSchema.parse({
      id: cmd.edgeId,
      type: cmd.type,
      sourceNodeId: cmd.sourceNodeId,
      sourcePortId: cmd.sourcePortId,
      targetNodeId: cmd.targetNodeId,
      targetPortId: cmd.targetPortId,
      condition: cmd.condition,
      label: cmd.label,
      ordinal: cmd.ordinal,
    });
    const existing = tx
      .select()
      .from(operationEdges)
      .where(eq(operationEdges.id, cmd.edgeId))
      .get();
    if (existing) {
      if (existing.workflowId !== cmd.workflowId || existing.projectId !== cmd.projectId)
        return missing();
      const prior = edgesFor(tx, cmd.projectId, cmd.workflowId).find((e) => e.id === cmd.edgeId);
      if (!same(prior, edge))
        return productionError("stale_revision", "edge identity already has different content");
      return productionOk({ edge });
    }
    const validation = validateGraph(tx, cmd.projectId, cmd.workflowId, undefined, edge);
    if (!validation.valid)
      return validation.issues.some(
        (i) => i.code === "dangling_source" || i.code === "dangling_target",
      )
        ? missing()
        : invalid(validation.issues.map((i) => i.code).join(","));
    tx.insert(operationEdges)
      .values({
        ...edge,
        workflowId: cmd.workflowId,
        projectId: cmd.projectId,
        revision: workflow.revision + 1,
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ edge });
  });
}
function deleteOperationCommand(
  db: MarkArtLandDb,
  input: DeleteOperationInput,
): ProductionResult<{ operationId: string; revision: number }> {
  const parsed = DeleteOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid archive input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const row = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (!row) return missing();
    if (row.revision !== cmd.expectedRevision)
      return productionError("stale_revision", "operation revision changed");
    if (row.state === "archived")
      return productionOk({ operationId: cmd.operationId, revision: row.revision });
    if (
      edgesFor(tx, cmd.projectId, cmd.workflowId).some(
        (e) => e.sourceNodeId === cmd.operationId || e.targetNodeId === cmd.operationId,
      )
    )
      return invalid("operation is referenced by edges");
    tx.insert(operationNodeRevisions)
      .values({
        ...row,
        id: newId("onr"),
        revision: row.revision + 1,
        state: "archived",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operationId: cmd.operationId, revision: row.revision + 1 });
  });
}

function withReceipt<T>(
  db: MarkArtLandDb,
  command: string,
  input: { projectId: string; requestId: string },
  execute: (db: MarkArtLandDb) => ProductionResult<T>,
): ProductionResult<T> {
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, stable(v)]),
          )
        : value;
  const requestHash = createHash("sha256")
    .update(JSON.stringify(stable(input)))
    .digest("hex");
  return db.transaction((tx) => {
    const receipt = tx
      .select()
      .from(operationCommandReceipts)
      .where(
        and(
          eq(operationCommandReceipts.projectId, input.projectId),
          eq(operationCommandReceipts.requestId, input.requestId),
        ),
      )
      .get();
    if (receipt) {
      if (receipt.command !== command || receipt.requestHash !== requestHash)
        return productionError(
          "stale_revision",
          "requestId already used for different command input",
        );
      return receipt.result as ProductionResult<T>;
    }
    const result = execute(tx as unknown as MarkArtLandDb);
    if (result.ok)
      tx.insert(operationCommandReceipts)
        .values({
          projectId: input.projectId,
          requestId: input.requestId,
          command,
          requestHash,
          result,
          createdAt: Date.now(),
        })
        .run();
    return result;
  });
}

export function createWorkflow(
  db: MarkArtLandDb,
  input: CreateWorkflowInput,
): ReturnType<typeof createWorkflowCommand> {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid createWorkflow input");
  return withReceipt(db, "createWorkflow", parsed.data, (tx) =>
    createWorkflowCommand(tx, parsed.data),
  );
}

export function addOperation(
  db: MarkArtLandDb,
  input: AddOperationInput,
): ReturnType<typeof addOperationCommand> {
  const parsed = AddOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid addOperation input");
  return withReceipt(db, "addOperation", parsed.data, (tx) => addOperationCommand(tx, parsed.data));
}

export function updateOperation(
  db: MarkArtLandDb,
  input: UpdateOperationInput,
): ReturnType<typeof updateOperationCommand> {
  const parsed = UpdateOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid updateOperation input");
  return withReceipt(db, "updateOperation", parsed.data, (tx) =>
    updateOperationCommand(tx, parsed.data),
  );
}

export function linkOperations(
  db: MarkArtLandDb,
  input: LinkOperationsInput,
): ReturnType<typeof linkOperationsCommand> {
  const parsed = LinkOperationsInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid linkOperations input");
  return withReceipt(db, "linkOperations", parsed.data, (tx) =>
    linkOperationsCommand(tx, parsed.data),
  );
}

export function deleteOperation(
  db: MarkArtLandDb,
  input: DeleteOperationInput,
): ReturnType<typeof deleteOperationCommand> {
  const parsed = DeleteOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid deleteOperation input");
  return withReceipt(db, "deleteOperation", parsed.data, (tx) =>
    deleteOperationCommand(tx, parsed.data),
  );
}
