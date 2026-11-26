/**
 * 交付创建前的统一门禁：把「交付门禁结果」与「工作流评审门禁」两路证据合成一个允许/阻断判定。
 *
 * 数据流：`deliveryGateCommands.resolveDeliveryGate` 与 `workflowReviewGate` → 本模块 →
 * 导出、交付资产、交付变体三处创建入口。
 * 不变量：只认当前有效的证据；`legacy_unchecked`、`unchecked`、`stale` 与解析失败一律阻断，
 * 不得降级为放行。`allowed` 只由命名的 reason 集合算出，调用方能拿到具体原因。
 * 失败语义：{@link assertProjectDeliveryGate} 在阻断时抛 {@link DeliveryGateAssertionError}，
 * 错误 code 固定 `delivery_gate_assertion_blocked`，`evaluation.reasons` 带具体判据。
 * 同构：`workflowReviewGate` 把不可达 gate 视为 satisfied，本模块刻意不放宽，改动时同步。
 * 自动生产：项目级入口 {@link evaluateProjectDeliveryGateAssertion} 读
 * `settings.automation_policy`；`deliveryReview` 门自动时把 `allowManualApproval` 视为真，并给
 * 纯函数传 `allowAutomatedReview`，把「可达但没有评审记录」记为 `workflow_review_automated`
 * 放行。自动化只补「人还没点」这一层证据；`fail`、`stale`、`legacy_unchecked`、
 * `review_unreachable` 等确定性阻断仍 fail closed，review 模式行为与改动前逐字节一致。
 */

import type { MuvkaDb } from "@muvka/db";
import { isGateAutomated } from "@muvka/shared";
import { readAutomationPolicy } from "./automationPolicyStore";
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

/** 三处需要门禁的创建入口：导出、交付资产、交付变体。 */
export const DELIVERY_GATE_ASSERTION_TARGETS = [
  "export",
  "delivery_asset",
  "delivery_variant",
] as const;

/** 三种创建入口的标识，落库与错误详情里用同名字符串。 */
export type DeliveryGateAssertionTarget = (typeof DELIVERY_GATE_ASSERTION_TARGETS)[number];

/** 一次断言可能的判据；只有列在 `allowed` 白名单里的 reason 不算阻断。 */
export interface DeliveryGateAssertionInput extends DeliveryGateApplicability {
  target: DeliveryGateAssertionTarget;
  /**
   * 本次创建涉及的工作流对象 id。传空数组会评估所有已配置的评审 gate，
   * 这样调用方不能靠「不传目标 id」绕过评审。
   */
  workflowTargetObjectIds?: string[];
  /** 遗留证据里的失败原因，仅在 `resolveDeliveryGate` 回退到旧记录时使用。 */
  legacyErrorReason?: string | null;
  /** 默认不允许用户手动批准放行；只有显式传 `true` 的入口才认手动批准。 */
  allowManualApproval?: boolean;
}

/** 断言的判据枚举，取值即落库与前端展示用的稳定字符串。 */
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
  | "workflow_review_gates_absent"
  /**
   * 自动生产模式专属的「允许」判据：评审 gate 可达、但还没有成功的评审记录，由策略代为放行。
   * 只有项目级入口在 `deliveryReview` 门自动时才会产生，且只出现在 `allowed === true` 的
   * evaluation 里；阻断路径不会出现这个原因，前端无需为它写失败文案。
   */
  | "workflow_review_automated";

/** 一次断言的完整结论：判定、判据、两路原始证据都保留，便于调用方记录与排查。 */
export interface DeliveryGateAssertionEvaluation {
  target: DeliveryGateAssertionTarget;
  allowed: boolean;
  /** 命中的判据集合；`allowed` 为真时只含通过与「未配置评审 gate」。 */
  reasons: DeliveryGateAssertionReason[];
  gate: DeliveryGateResolution;
  workflowReview: WorkflowReviewGateEvaluation;
}

/**
 * 阻断创建时抛出的错误。
 *
 * `code` 固定 `delivery_gate_assertion_blocked`，`evaluation.reasons` 保留具体判据，
 * 调用方不得只按 code 判断原因。catch 之后必须维持阻断，不得吞掉错误继续创建。
 */
export class DeliveryGateAssertionError extends Error {
  readonly code = "delivery_gate_assertion_blocked";

  constructor(readonly evaluation: DeliveryGateAssertionEvaluation) {
    super("delivery_gate_assertion_blocked");
    this.name = "DeliveryGateAssertionError";
  }
}

/**
 * 纯函数判定：给定已解析的门禁结果与工作流评审结果，算出是否允许创建。
 *
 * 不查库、不抛错，便于路由层先取证据再断言。返回命名的 reason 而不是一个笼统失败，
 * 让调用方能区分「过期」「遗留未检查」「证据不可用」。
 *
 * `allowAutomatedReview` 只由项目级入口在自动生产策略命中 `deliveryReview` 门时传 `true`；
 * 默认 `false` 时与改动前完全一致。它只把「评审 gate 可达但没有成功评审记录」记为
 * `workflow_review_automated`；确定性阻断（`review_unreachable`、质量失败等）不受影响。
 */
export function evaluateDeliveryGateAssertion(
  input: Pick<DeliveryGateAssertionInput, "target" | "allowManualApproval"> & {
    /** 自动生产策略是否允许以「评审记录缺失」为由放行；见函数注释。 */
    allowAutomatedReview?: boolean;
  },
  gate: DeliveryGateResolution,
  workflowReview: WorkflowReviewGateEvaluation,
): DeliveryGateAssertionEvaluation {
  const reasons = deliveryGateReasons(gate, input.allowManualApproval === true);
  reasons.push(...workflowReviewReasons(workflowReview, input.allowAutomatedReview === true));
  return {
    target: input.target,
    allowed: reasons.every(
      (reason) =>
        reason === "delivery_gate_passed" ||
        reason === "delivery_gate_manual_approved" ||
        reason === "workflow_review_gates_absent" ||
        reason === "workflow_review_automated",
    ),
    reasons,
    gate,
    workflowReview,
  };
}

/**
 * 解析项目门禁证据后判定是否允许创建：先取交付门禁，再评估工作流评审。
 *
 * `gate.ok` 为假时抛普通 `Error`（code 形如 `delivery_gate_assertion_resolution_failed:<原因>`）；
 * 证据解析失败属于系统问题，不能当成「无 gate」放行。判定结果不落库，只读。
 *
 * 自动生产：读 `settings.automation_policy`，`deliveryReview` 门自动时把 `allowManualApproval`
 * 视为真（人工批准过的 gate 直接算证据）并传 `allowAutomatedReview`（无评审记录按策略放行）。
 * 这里不另建自动决定记录：自动证据的留痕来自 `reviewerId`/reason 字段或策略本身，断言只做判定。
 */
export function evaluateProjectDeliveryGateAssertion(
  db: MuvkaDb,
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
  const automatedReview = isGateAutomated(readAutomationPolicy(db), "deliveryReview");
  return evaluateDeliveryGateAssertion(
    {
      target: input.target,
      // 自动模式把既有的人工批准当有效证据；未显式允许人工批准的入口在 review 模式仍阻断。
      allowManualApproval: input.allowManualApproval === true || automatedReview,
      allowAutomatedReview: automatedReview,
    },
    gate.value,
    workflowReview,
  );
}

/** 失败即阻断：下游导出、交付资产、交付变体的创建入口都必须先调它，阻断时抛错。 */
export function assertProjectDeliveryGate(
  db: MuvkaDb,
  context: OperationContext,
  input: DeliveryGateAssertionInput,
): DeliveryGateAssertionEvaluation {
  const evaluation = evaluateProjectDeliveryGateAssertion(db, context, input);
  if (!evaluation.allowed) throw new DeliveryGateAssertionError(evaluation);
  return evaluation;
}

/**
 * 把交付门禁结果折成 reason：先看 applicability（过期、遗留、未检查都阻断），
 * 再看 status；`manual` 还要同时满足「入口允许手动批准」且决定是 `approve`。
 */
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

/**
 * 把工作流评审结果折成 reason。一个评审 gate 都未配置时返回
 * `workflow_review_gates_absent`，这一条不算阻断。
 *
 * `allowAutomatedReview` 为真时，把「可达但没有成功评审记录」（`review_missing`）改记为
 * `workflow_review_automated`。其它未满足原因（质量 `quality_failed` / `quality_uncertain`）
 * 仍记 `workflow_review_missing`，即自动生产不覆盖媒体实测失败。
 */
function workflowReviewReasons(
  evaluation: WorkflowReviewGateEvaluation,
  allowAutomatedReview: boolean,
): DeliveryGateAssertionReason[] {
  if (evaluation.gates.length === 0) return ["workflow_review_gates_absent"];
  return evaluation.gates.flatMap((gate) => {
    // 不可达 gate 在工作流层被视为 satisfied（场景配置问题不该永久阻断用户入口，
    // 见 workflowReviewGate.ts），但交付是最后一道门：这里先看 reason 再看 satisfied，
    // 保证「永远无法取证的 review gate」不会静默放行交付物。自动化策略也不覆盖这一条。
    if (gate.reason === "review_unreachable") return ["workflow_review_unreachable"];
    if (gate.satisfied) return [];
    if (allowAutomatedReview && gate.reason === "review_missing") {
      return ["workflow_review_automated"];
    }
    return ["workflow_review_missing"];
  });
}
