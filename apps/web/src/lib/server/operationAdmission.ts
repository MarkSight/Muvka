/**
 * Call policy admission — separates "can connect" (edge validity) from
 * "can call" (policy, budget, review gates) for model workflow nodes.
 *
 * Admission is the intersection of:
 *   user permissions ∩ scenario allowed operations ∩ registered capability ∩
 *   port satisfiability
 *
 * An edge may be connectable (ports compatible, types valid) but the target
 * operation may not be callable due to policy, budget, or review gates.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-008, D-018
 */

import {
  NonNegativeIntSchema,
  PlanIdSchema,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";
import { type BudgetView, BudgetViewSchema, checkBudgetHardCap } from "@markartland/shared";
import {
  EDGE_TYPES,
  type EdgeType,
  type OperationEdge,
  type OperationEdgeCondition,
  validatePortCompatibility,
} from "@markartland/shared/operationGraph";
import {
  type CapabilityVariant,
  OPERATION_KINDS,
  OPERATION_NODE_CATEGORIES,
  type OperationKind,
  type OperationNodeCategory,
  type OperationPort,
} from "@markartland/shared/operationNode";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Admission input schemas
// ---------------------------------------------------------------------------

/** User's permissions relevant to operation admission. */
export const UserPermissionsSchema = z
  .object({
    userId: PlanIdSchema,
    projectRole: z.enum(["owner", "editor", "viewer"]).default("editor"),
    allowedOperationKinds: z.array(z.enum(OPERATION_KINDS)).default([]),
    allowedCategories: z.array(z.enum(OPERATION_NODE_CATEGORIES)).default([]),
    canExecute: z.boolean().default(false),
    canEdit: z.boolean().default(true),
    canDelete: z.boolean().default(false),
    budgetApprovalLimit: z.number().int().nonnegative().default(0),
  })
  .strict();
export type UserPermissions = z.infer<typeof UserPermissionsSchema>;

/** Scenario-level constraints on which operations are allowed. */
export const ScenarioConstraintsSchema = z
  .object({
    scenarioId: PlanIdSchema,
    allowedOperationKinds: z.array(z.enum(OPERATION_KINDS)).default([]),
    allowedCategories: z.array(z.enum(OPERATION_NODE_CATEGORIES)).default([]),
    maxNodes: z.number().int().positive().default(100),
    maxEdges: z.number().int().positive().default(200),
  })
  .strict();
export type ScenarioConstraints = z.infer<typeof ScenarioConstraintsSchema>;

/** Full admission check input. */
export const AdmissionCheckInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    sourceNodeId: PlanIdSchema,
    targetNodeId: PlanIdSchema,
    edgeType: z.enum(EDGE_TYPES).optional(),
    sourceCategory: z.enum(OPERATION_NODE_CATEGORIES),
    targetCategory: z.enum(OPERATION_NODE_CATEGORIES),
    operationKind: z.enum(OPERATION_KINDS).nullable(),
    estimatedCostMinor: z.number().int().nonnegative(),
    nodeCount: z.number().int().nonnegative(),
    edgeCount: z.number().int().nonnegative(),
    /** Ports for compatibility check when the edge carries data. */
    sourcePort: z
      .object({
        portId: PlanIdSchema,
        mediaType: z.string(),
        direction: z.enum(["input", "output"]),
      })
      .nullable()
      .default(null),
    targetPort: z
      .object({
        portId: PlanIdSchema,
        mediaType: z.string(),
        direction: z.enum(["input", "output"]),
      })
      .nullable()
      .default(null),
    /** The capability variant the target operation intends to use. */
    capabilityVariant: z
      .object({
        variantId: PlanIdSchema,
        operationKind: z.enum(OPERATION_KINDS),
        requiredInputPorts: z.array(PlanIdSchema).default([]),
        outputPortIds: z.array(PlanIdSchema).default([]),
      })
      .nullable()
      .default(null),
    /** The deployment binding to use. */
    bindingId: PlanIdSchema.nullable().default(null),
    /** User permissions at check time. */
    permissions: UserPermissionsSchema,
    /** Scenario constraints for the current production context. */
    scenarioConstraints: ScenarioConstraintsSchema.nullable().default(null),
  })
  .strict();
export type AdmissionCheckInput = z.input<typeof AdmissionCheckInputSchema>;

/** Result of the "can connect" gate. */
export interface ConnectivityResult {
  connectable: boolean;
  issues: string[];
}

/** Result of the "can call" gate. */
export interface CallabilityResult {
  callable: boolean;
  issues: string[];
}

/** Combined admission result. */
export interface AdmissionResult {
  workflowId: string;
  sourceNodeId: string;
  targetNodeId: string;
  connectivity: ConnectivityResult;
  callability: CallabilityResult;
}

// ---------------------------------------------------------------------------
// Call policy input schemas
// ---------------------------------------------------------------------------

export const CallPolicyInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    callerUserId: PlanIdSchema,
    operationKind: z.enum(OPERATION_KINDS),
    category: z.enum(OPERATION_NODE_CATEGORIES),
    variantId: PlanIdSchema.nullable().default(null),
    bindingId: PlanIdSchema.nullable().default(null),
    estimatedCostMinor: z.number().int().nonnegative().default(0),
    requiresApproval: z.boolean().default(false),
    permissions: UserPermissionsSchema,
  })
  .strict();
export type CallPolicyInput = z.input<typeof CallPolicyInputSchema>;

export interface CallPolicyResult {
  allowed: boolean;
  reasons: string[];
  requiresApproval: boolean;
  approvalDeadlineMs: number | null;
}

// ---------------------------------------------------------------------------
// Budget check input schemas
// ---------------------------------------------------------------------------

export const BudgetCheckInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    operationId: PlanIdSchema.nullable().default(null),
    estimatedCostMinor: z.number().int().nonnegative(),
    budgetView: BudgetViewSchema,
    hardCapMinor: z.number().int().nonnegative().nullable().default(null),
  })
  .strict();
export type BudgetCheckInput = z.input<typeof BudgetCheckInputSchema>;

export interface BudgetCheckResult {
  sufficient: boolean;
  issues: string[];
  remainingBudget: number | null;
}

// ---------------------------------------------------------------------------
// Core admission logic
// ---------------------------------------------------------------------------

/**
 * Check the "can connect" gate — whether an edge is valid between two nodes
 * regardless of whether the target can actually be called.
 *
 * Validates:
 * - No self-loop
 * - Node category compatibility (resource/group nodes cannot be connected
 *   with execution edges)
 * - Port existence and direction for data edges
 * - Media type compatibility for data edges
 */
export function checkEdgeConnectability(input: {
  edgeType: EdgeType;
  sourceNodeId: string;
  targetNodeId: string;
  sourceCategory: OperationNodeCategory;
  targetCategory: OperationNodeCategory;
  sourcePort: { portId: string; mediaType: string; direction: string } | null;
  targetPort: { portId: string; mediaType: string; direction: string } | null;
}): ConnectivityResult {
  const issues: string[] = [];

  // 1. Self-loop check
  if (input.sourceNodeId === input.targetNodeId) {
    issues.push("Self-loop edges are not allowed");
    return { connectable: false, issues };
  }

  // 2. Non-executable categories cannot participate in execution edges
  const executionEdges: EdgeType[] = ["depends_on", "review_required"];
  if (executionEdges.includes(input.edgeType)) {
    const executableCategories: OperationNodeCategory[] = ["operation", "workflow", "gate"];
    if (
      !executableCategories.includes(input.sourceCategory) ||
      !executableCategories.includes(input.targetCategory)
    ) {
      issues.push(
        `Execution edge type "${input.edgeType}" requires both nodes to be executable categories (operation, workflow, gate)`,
      );
    }
  }

  // 3. For data edges, validate ports
  if (input.edgeType === "data") {
    if (
      input.sourceCategory === "group" ||
      input.targetCategory === "group" ||
      input.targetCategory === "resource"
    )
      issues.push("Invalid data edge categories");
    if (!input.sourcePort) {
      issues.push("Data edge requires a source port");
    } else if (input.sourcePort.direction !== "output") {
      issues.push(`Source port must be an output port, got "${input.sourcePort.direction}"`);
    }

    if (!input.targetPort) {
      issues.push("Data edge requires a target port");
    } else if (input.targetPort.direction !== "input") {
      issues.push(`Target port must be an input port, got "${input.targetPort.direction}"`);
    }

    // Media type compatibility
    if (input.sourcePort && input.targetPort) {
      const sourceMedia = input.sourcePort.mediaType;
      const targetMedia = input.targetPort.mediaType;
      if (sourceMedia !== "any" && targetMedia !== "any" && sourceMedia !== targetMedia) {
        issues.push(`Media type mismatch: "${sourceMedia}" cannot connect to "${targetMedia}"`);
      }
    }
  }

  // 4. Contains edges require proper hierarchy
  if (input.edgeType === "contains") {
    if (input.sourceCategory !== "workflow") {
      issues.push("Only workflow nodes can be source of a contains edge");
    }
    const containable: OperationNodeCategory[] = ["operation", "gate", "group", "resource"];
    if (!containable.includes(input.targetCategory)) {
      issues.push(`Target category "${input.targetCategory}" cannot be contained in a workflow`);
    }
  }

  return {
    connectable: issues.length === 0,
    issues,
  };
}

/**
 * Check the "can call" gate — whether the target operation can actually be
 * dispatched given permissions, budget, capability registration, and approval
 * requirements.
 *
 * This is independent of edge connectivity: a node may be connectable but not
 * callable due to policy/budget/review gates (D-018).
 */
export function checkOperationCallability(input: {
  permissions: UserPermissions;
  capabilityVariant: {
    variantId: string;
    operationKind: OperationKind;
    requiredInputPorts: string[];
    outputPortIds: string[];
  } | null;
  operationKind: OperationKind | null;
  operationCategory: OperationNodeCategory;
  estimatedCostMinor: number;
}): CallabilityResult {
  const issues: string[] = [];

  // 1. Non-executable categories are never callable
  if (input.operationCategory === "resource" || input.operationCategory === "group") {
    issues.push(`Nodes of category "${input.operationCategory}" are not callable`);
    return { callable: false, issues };
  }

  // 2. User must have execute permission
  if (!input.permissions.canExecute) {
    issues.push("User does not have execute permission");
  }

  // 3. Operation kind must be in user's allowed list (if list is non-empty)
  if (
    input.operationKind &&
    input.permissions.allowedOperationKinds.length > 0 &&
    !input.permissions.allowedOperationKinds.includes(input.operationKind)
  ) {
    issues.push(`Operation kind "${input.operationKind}" is not in the user's allowed list`);
  }

  // 4. Category must be in user's allowed list (if list is non-empty)
  if (
    input.permissions.allowedCategories.length > 0 &&
    !input.permissions.allowedCategories.includes(input.operationCategory)
  ) {
    issues.push(`Category "${input.operationCategory}" is not in the user's allowed categories`);
  }

  // 5. If a capability variant is specified, check it supports the operation kind
  if (input.operationCategory === "operation" && !input.capabilityVariant)
    issues.push("Operation requires a registered capability variant");
  if (input.capabilityVariant) {
    if (input.operationKind && input.capabilityVariant.operationKind !== input.operationKind) {
      issues.push(
        `Capability variant "${input.capabilityVariant.variantId}" does not support operation kind "${input.operationKind}"`,
      );
    }
  }

  // 6. Budget approval limit check (cost component handled separately)
  if (
    input.estimatedCostMinor > 0 &&
    input.permissions.budgetApprovalLimit > 0 &&
    input.estimatedCostMinor > input.permissions.budgetApprovalLimit
  ) {
    issues.push(
      `Estimated cost ${input.estimatedCostMinor} exceeds user's budget approval limit ${input.permissions.budgetApprovalLimit}`,
    );
  }

  return {
    callable: issues.length === 0,
    issues,
  };
}

/**
 * Full admission check: combines connectivity and callability.
 *
 * This enforces the D-018 principle that "can connect" and "can call" are
 * separate gates — an edge may be valid but the target operation may be
 * blocked by policy, budget, or review gates.
 */
export function checkOperationAdmission(input: AdmissionCheckInput): AdmissionResult {
  const parsed = AdmissionCheckInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      workflowId: input.workflowId,
      sourceNodeId: input.sourceNodeId,
      targetNodeId: input.targetNodeId,
      connectivity: { connectable: false, issues: ["Invalid admission input"] },
      callability: { callable: false, issues: ["Invalid admission input"] },
    };
  }

  const data = parsed.data;

  // Connectivity check — can the edge be drawn?
  // (Port compatibility uses the shared validatePortCompatibility from
  // operationGraph.ts when we have full port objects; here we use a simplified
  // check based on the provided port metadata.)
  const connectivity = checkEdgeConnectability({
    edgeType: data.edgeType ?? "data",
    sourceNodeId: data.sourceNodeId,
    targetNodeId: data.targetNodeId,
    sourceCategory: data.sourceCategory,
    targetCategory: data.targetCategory,
    sourcePort: data.sourcePort,
    targetPort: data.targetPort,
  });

  // Callability check — can the target operation be dispatched?
  const callability = checkOperationCallability({
    permissions: data.permissions,
    capabilityVariant: data.capabilityVariant,
    operationKind: data.operationKind,
    operationCategory: data.targetCategory,
    estimatedCostMinor: data.estimatedCostMinor,
  });

  const constraints = data.scenarioConstraints;
  if (constraints) {
    if (
      constraints.allowedCategories.length &&
      !constraints.allowedCategories.includes(data.targetCategory)
    )
      callability.issues.push("Category is not allowed by scenario");
    if (
      data.operationKind &&
      constraints.allowedOperationKinds.length &&
      !constraints.allowedOperationKinds.includes(data.operationKind)
    )
      callability.issues.push("Operation kind is not allowed by scenario");
    if (data.nodeCount > constraints.maxNodes || data.edgeCount > constraints.maxEdges)
      connectivity.issues.push("Scenario graph size limit exceeded");
  }
  connectivity.connectable = connectivity.issues.length === 0;
  callability.callable = callability.issues.length === 0;
  return {
    workflowId: data.workflowId,
    sourceNodeId: data.sourceNodeId,
    targetNodeId: data.targetNodeId,
    connectivity,
    callability,
  };
}

// ---------------------------------------------------------------------------
// Call policy evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluate whether the caller has budget, approval, and permissions to
 * dispatch an operation. This is the D-018 call policy gate.
 */
export function evaluateCallPolicy(input: CallPolicyInput): ProductionResult<CallPolicyResult> {
  const parsed = CallPolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "call policy input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }

  const data = parsed.data;
  const reasons: string[] = [];

  if (data.callerUserId !== data.permissions.userId)
    reasons.push("Caller identity does not match permissions");
  if (data.category === "resource" || data.category === "group")
    reasons.push("Node category is not executable");
  // 1. Execute permission
  if (!data.permissions.canExecute) {
    reasons.push("User does not have execute permission for this workflow");
  }

  // 2. Operation kind allowance
  if (
    data.permissions.allowedOperationKinds.length > 0 &&
    !data.permissions.allowedOperationKinds.includes(data.operationKind)
  ) {
    reasons.push(`Operation kind "${data.operationKind}" is not permitted for this user`);
  }

  // 3. Category allowance
  if (
    data.permissions.allowedCategories.length > 0 &&
    !data.permissions.allowedCategories.includes(data.category)
  ) {
    reasons.push(`Category "${data.category}" is not permitted for this user`);
  }

  // 4. Budget approval limit
  if (
    data.estimatedCostMinor > 0 &&
    data.permissions.budgetApprovalLimit > 0 &&
    data.estimatedCostMinor > data.permissions.budgetApprovalLimit
  ) {
    reasons.push(
      `Estimated cost ${data.estimatedCostMinor} exceeds approval limit ${data.permissions.budgetApprovalLimit}`,
    );
  }

  // 5. Approval requirement
  const requiresApproval = data.requiresApproval || reasons.length > 0;

  return productionOk({
    allowed: reasons.length === 0 && !requiresApproval,
    reasons,
    requiresApproval,
    approvalDeadlineMs: requiresApproval ? Date.now() + 24 * 60 * 60 * 1000 : null,
  });
}

// ---------------------------------------------------------------------------
// Budget check
// ---------------------------------------------------------------------------

/**
 * Check whether the budget has sufficient capacity for this operation.
 * Uses the shared `checkBudgetHardCap` from productionRun to enforce hard
 * caps, with additional workflow-level budget validation.
 */
export function checkBudgetAvailability(
  input: BudgetCheckInput,
): ProductionResult<BudgetCheckResult> {
  const parsed = BudgetCheckInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "budget check input validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }

  const data = parsed.data;
  const issues: string[] = [];

  // 1. Check hard cap
  const hardCapResult = checkBudgetHardCap({
    view: data.budgetView,
    hardCapMinor: data.hardCapMinor,
  });

  if (!hardCapResult.ok) {
    issues.push(hardCapResult.message);
    return productionOk({
      sufficient: false,
      issues,
      remainingBudget:
        data.hardCapMinor !== null
          ? Math.max(
              0,
              data.hardCapMinor - data.budgetView.reservedMinor - data.budgetView.actualMinor,
            )
          : null,
    });
  }

  // 2. Check if estimated cost can be accommodated
  const committed = data.budgetView.reservedMinor + data.budgetView.actualMinor;
  if (data.hardCapMinor !== null && committed + data.estimatedCostMinor > data.hardCapMinor) {
    issues.push(
      `Estimated cost ${data.estimatedCostMinor} exceeds remaining budget ${data.hardCapMinor - committed}`,
    );
    return productionOk({
      sufficient: false,
      issues,
      remainingBudget: data.hardCapMinor - committed,
    });
  }

  // 3. Check for unknown amounts that block budget enforcement
  if (data.budgetView.hasUnknownAmount && data.hardCapMinor !== null) {
    issues.push("Budget contains unknown amounts which prevent hard cap enforcement");
    return productionOk({
      sufficient: false,
      issues,
      remainingBudget: null,
    });
  }

  const remainingBudget =
    data.hardCapMinor !== null ? data.hardCapMinor - committed - data.estimatedCostMinor : null;

  return productionOk({
    sufficient: true,
    issues: [],
    remainingBudget,
  });
}

/**
 * Pure connectivity validation for a single edge, using the shared port
 * compatibility validator from operationGraph.ts. Returns a list of issues
 * (empty means the edge is connectable).
 *
 * This is the "can connect edge" half of the D-018 separation. The caller
 * provides resolved full port objects; the function does not load them from
 * the database.
 */
export function validateEdgeConnectivity(
  edge: OperationEdge,
  sourcePort: OperationPort | null,
  targetPort: OperationPort | null,
): string[] {
  const issues: string[] = [];

  if (edge.sourceNodeId === edge.targetNodeId) {
    issues.push("Self-loop edges are not allowed");
    return issues;
  }

  if (edge.type === "data") {
    const portIssue = validatePortCompatibility(edge, sourcePort, targetPort);
    if (portIssue) {
      issues.push(portIssue.message);
    }
  }

  return issues;
}
