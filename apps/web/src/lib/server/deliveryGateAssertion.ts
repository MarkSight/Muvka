import type { MarkArtLandDb } from "@markartland/db";
import type { OperationContext } from "./dataObjects/contracts";
import {
  type DeliveryGateApplicability,
  type DeliveryGateResolution,
  resolveDeliveryGate,
} from "./dataObjects/deliveryGateCommands";
import {
  type WorkflowReviewGateEvaluation,
  evaluateProjectWorkflowReviewGates,
} from "./workflowReviewGate";

export const DELIVERY_GATE_ASSERTION_TARGETS = [
  "export",
  "delivery_asset",
  "delivery_variant",
] as const;

export type DeliveryGateAssertionTarget = (typeof DELIVERY_GATE_ASSERTION_TARGETS)[number];

export interface DeliveryGateAssertionInput extends DeliveryGateApplicability {
  target: DeliveryGateAssertionTarget;
  /**
   * Workflow object ids covered by this creation. An empty list deliberately
   * evaluates every configured review gate, so callers cannot bypass review by
   * omitting a target id.
   */
  workflowTargetObjectIds?: string[];
  legacyErrorReason?: string | null;
  /** A caller must opt in before a user-recorded manual approval can release creation. */
  allowManualApproval?: boolean;
}

export type DeliveryGateAssertionReason =
  | "delivery_gate_passed"
  | "delivery_gate_manual_approved"
  | "delivery_gate_manual_not_allowed"
  | "delivery_gate_manual_not_approved"
  | "delivery_gate_failed"
  | "delivery_gate_pending"
  | "delivery_gate_unchecked"
  | "delivery_gate_stale"
  | "delivery_gate_legacy_unchecked"
  | "workflow_review_missing"
  | "workflow_review_unreachable"
  | "workflow_review_gates_absent";

export interface DeliveryGateAssertionEvaluation {
  target: DeliveryGateAssertionTarget;
  allowed: boolean;
  reasons: DeliveryGateAssertionReason[];
  gate: DeliveryGateResolution;
  workflowReview: WorkflowReviewGateEvaluation;
}

export class DeliveryGateAssertionError extends Error {
  readonly code = "delivery_gate_assertion_blocked";

  constructor(readonly evaluation: DeliveryGateAssertionEvaluation) {
    super("delivery_gate_assertion_blocked");
    this.name = "DeliveryGateAssertionError";
  }
}

/**
 * Evaluates the two independent sources of authority needed before a delivery
 * creation: a current delivery-gate result and every applicable workflow
 * review. It returns named reasons rather than collapsing stale, legacy and
 * unavailable evidence into a generic failure.
 */
export function evaluateDeliveryGateAssertion(
  input: Pick<DeliveryGateAssertionInput, "target" | "allowManualApproval">,
  gate: DeliveryGateResolution,
  workflowReview: WorkflowReviewGateEvaluation,
): DeliveryGateAssertionEvaluation {
  const reasons = deliveryGateReasons(gate, input.allowManualApproval === true);
  reasons.push(...workflowReviewReasons(workflowReview));
  return {
    target: input.target,
    allowed: reasons.every(
      (reason) =>
        reason === "delivery_gate_passed" ||
        reason === "delivery_gate_manual_approved" ||
        reason === "workflow_review_gates_absent",
    ),
    reasons,
    gate,
    workflowReview,
  };
}

export function evaluateProjectDeliveryGateAssertion(
  db: MarkArtLandDb,
  context: OperationContext,
  input: DeliveryGateAssertionInput,
): DeliveryGateAssertionEvaluation {
  const gate = resolveDeliveryGate(db, context, input);
  if (!gate.ok) {
    throw new Error(`delivery_gate_assertion_resolution_failed:${gate.code}`);
  }
  const workflowReview = evaluateProjectWorkflowReviewGates(
    db,
    context.projectId ?? "",
    input.workflowTargetObjectIds ?? [],
  );
  return evaluateDeliveryGateAssertion(input, gate.value, workflowReview);
}

/** Fail closed. Downstream export, asset and variant owners must call this before creation. */
export function assertProjectDeliveryGate(
  db: MarkArtLandDb,
  context: OperationContext,
  input: DeliveryGateAssertionInput,
): DeliveryGateAssertionEvaluation {
  const evaluation = evaluateProjectDeliveryGateAssertion(db, context, input);
  if (!evaluation.allowed) throw new DeliveryGateAssertionError(evaluation);
  return evaluation;
}

function deliveryGateReasons(
  gate: DeliveryGateResolution,
  allowManualApproval: boolean,
): DeliveryGateAssertionReason[] {
  if (gate.applicability === "stale") return ["delivery_gate_stale"];
  if (gate.applicability === "legacy_unchecked") return ["delivery_gate_legacy_unchecked"];
  if (gate.applicability === "unchecked") return ["delivery_gate_unchecked"];

  switch (gate.status) {
    case "pass":
      return ["delivery_gate_passed"];
    case "manual":
      if (!allowManualApproval) return ["delivery_gate_manual_not_allowed"];
      return gate.run.manualDecision?.decision === "approve"
        ? ["delivery_gate_manual_approved"]
        : ["delivery_gate_manual_not_approved"];
    case "fail":
      return ["delivery_gate_failed"];
    case "pending":
      return ["delivery_gate_pending"];
    case "unchecked":
      return ["delivery_gate_unchecked"];
    case "stale":
      return ["delivery_gate_stale"];
  }
}

function workflowReviewReasons(
  evaluation: WorkflowReviewGateEvaluation,
): DeliveryGateAssertionReason[] {
  if (evaluation.gates.length === 0) return ["workflow_review_gates_absent"];
  return evaluation.gates.flatMap((gate) => {
    // 不可达 gate 在工作流层被视为 satisfied（场景配置问题不该永久阻断用户入口，
    // 见 workflowReviewGate.ts），但交付是最后一道门：这里先看 reason 再看 satisfied，
    // 保证"永远无法取证的 review gate"不会静默放行交付物。
    if (gate.reason === "review_unreachable") return ["workflow_review_unreachable"];
    if (gate.satisfied) return [];
    return ["workflow_review_missing"];
  });
}
