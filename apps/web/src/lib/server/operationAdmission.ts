/**
 * 操作节点的调用准入：把「能不能连」（边是否合法）与「能不能调」（策略、预算、审批门）分开判定。
 *
 * 准入是四者的交集：用户权限 ∩ 场景允许的操作 ∩ 已注册的能力变体 ∩ 端口可满足。一条边可能
 * 连得上（端口兼容、类型合法），但目标操作因策略、预算或审批门而不可调用；两个结论分别放在
 * `connectivity` 与 `callability` 里返回，调用方自己决定怎么展示。
 * 边界：全是纯函数，不读库、不写库，也不做鉴权——权限与预算视图由调用方取好传进来。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-008、D-018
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

// ── 准入输入 schema ────────────────────────────────────────────────────────────

/**
 * 与准入相关的用户权限快照；`.strict()`，多给字段会被判成输入非法而不是忽略。
 * 注意两个「空列表 = 不限制」的字段：只有列表非空时才会逐项比对。
 */
export const UserPermissionsSchema = z
  .object({
    userId: PlanIdSchema,
    /** 项目角色；缺省按 `editor` 处理，仅作记录，准入判定用的是下面几个布尔量。 */
    projectRole: z.enum(["owner", "editor", "viewer"]).default("editor"),
    /** 允许的操作种类；空数组表示不按种类限制。 */
    allowedOperationKinds: z.array(z.enum(OPERATION_KINDS)).default([]),
    /** 允许的节点类别；空数组表示不按类别限制。 */
    allowedCategories: z.array(z.enum(OPERATION_NODE_CATEGORIES)).default([]),
    /** 是否允许执行；缺省 `false`，即默认不允许发起新调用。 */
    canExecute: z.boolean().default(false),
    canEdit: z.boolean().default(true),
    canDelete: z.boolean().default(false),
    /** 免审批的额度上限，单位与 `estimatedCostMinor` 一致（最小货币单位）；0 表示不设上限。 */
    budgetApprovalLimit: z.number().int().nonnegative().default(0),
  })
  .strict();
export type UserPermissions = z.infer<typeof UserPermissionsSchema>;

/**
 * 场景（剧集/项目制作方案）对操作图的约束。
 * `allowed*` 为空数组表示该维度不限制；`maxNodes`/`maxEdges` 只限制图规模，超限写进
 * `connectivity.issues`，不阻断已有图。
 */
export const ScenarioConstraintsSchema = z
  .object({
    scenarioId: PlanIdSchema,
    allowedOperationKinds: z.array(z.enum(OPERATION_KINDS)).default([]),
    allowedCategories: z.array(z.enum(OPERATION_NODE_CATEGORIES)).default([]),
    /** 图内节点数上限。 */
    maxNodes: z.number().int().positive().default(100),
    /** 图内边数上限。 */
    maxEdges: z.number().int().positive().default(200),
  })
  .strict();
export type ScenarioConstraints = z.infer<typeof ScenarioConstraintsSchema>;

/**
 * 一次准入判定的完整输入。
 * `sourcePort`/`targetPort`/`capabilityVariant`/`bindingId`/`scenarioConstraints` 都允许为
 * `null`：没有这些信息时对应维度不做判定，而不是判失败。
 */
export const AdmissionCheckInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    sourceNodeId: PlanIdSchema,
    targetNodeId: PlanIdSchema,
    /** 边的类型；不给按 `data` 处理。 */
    edgeType: z.enum(EDGE_TYPES).optional(),
    sourceCategory: z.enum(OPERATION_NODE_CATEGORIES),
    targetCategory: z.enum(OPERATION_NODE_CATEGORIES),
    /** 目标节点的操作种类；资源/分组节点等没有种类时传 `null`。 */
    operationKind: z.enum(OPERATION_KINDS).nullable(),
    /** 本次调用的预估费用，单位与预算视图的 `*Minor` 一致（最小货币单位）。 */
    estimatedCostMinor: z.number().int().nonnegative(),
    /** 当前图规模，用于和场景上限比对。 */
    nodeCount: z.number().int().nonnegative(),
    edgeCount: z.number().int().nonnegative(),
    /** 边携带数据时的源端口；`null` 表示不校验端口。 */
    sourcePort: z
      .object({
        portId: PlanIdSchema,
        mediaType: z.string(),
        direction: z.enum(["input", "output"]),
      })
      .nullable()
      .default(null),
    /** 边携带数据时的目标端口；`null` 表示不校验端口。 */
    targetPort: z
      .object({
        portId: PlanIdSchema,
        mediaType: z.string(),
        direction: z.enum(["input", "output"]),
      })
      .nullable()
      .default(null),
    /** 目标操作打算用的能力变体；operation 类节点没给会被判不可调用。 */
    capabilityVariant: z
      .object({
        variantId: PlanIdSchema,
        operationKind: z.enum(OPERATION_KINDS),
        requiredInputPorts: z.array(PlanIdSchema).default([]),
        outputPortIds: z.array(PlanIdSchema).default([]),
      })
      .nullable()
      .default(null),
    /** 本次要用的部署绑定 id；`null` 表示未指定，准入阶段不校验绑定。 */
    bindingId: PlanIdSchema.nullable().default(null),
    /** 判定时点的用户权限。 */
    permissions: UserPermissionsSchema,
    /** 当前制作场景的约束；`null` 表示没有场景限制。 */
    scenarioConstraints: ScenarioConstraintsSchema.nullable().default(null),
  })
  .strict();
export type AdmissionCheckInput = z.input<typeof AdmissionCheckInputSchema>;

/** 「能不能连」的结果；`issues` 为空即 `connectable`。 */
export interface ConnectivityResult {
  connectable: boolean;
  issues: string[];
}

/** 「能不能调」的结果；`issues` 为空即 `callable`。 */
export interface CallabilityResult {
  callable: boolean;
  issues: string[];
}

/**
 * 合并后的准入结果。两个门独立成立：`connectable` 为真不代表 `callable` 为真，
 * 反之亦然（资源节点可连接但不可调用）。
 */
export interface AdmissionResult {
  workflowId: string;
  sourceNodeId: string;
  targetNodeId: string;
  connectivity: ConnectivityResult;
  callability: CallabilityResult;
}

// ── 调用策略输入 schema ──────────────────────────────────────────────────────────

/** 调用策略（D-018）判定输入；`.strict()`，字段缺省值见各字段注释。 */
export const CallPolicyInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    /** 发起调用的用户；必须与 `permissions.userId` 一致，否则判定不通过。 */
    callerUserId: PlanIdSchema,
    operationKind: z.enum(OPERATION_KINDS),
    category: z.enum(OPERATION_NODE_CATEGORIES),
    /** 能力变体 id；`null` 表示未指定，仅作记录。 */
    variantId: PlanIdSchema.nullable().default(null),
    /** 部署绑定 id；`null` 表示未指定，仅作记录。 */
    bindingId: PlanIdSchema.nullable().default(null),
    /** 预估费用，单位与权限里的 `budgetApprovalLimit` 一致；缺省 0 表示不校验额度。 */
    estimatedCostMinor: z.number().int().nonnegative().default(0),
    /** 上游是否要求人工审批；为真时即使没有其他问题也要走审批。 */
    requiresApproval: z.boolean().default(false),
    permissions: UserPermissionsSchema,
  })
  .strict();
export type CallPolicyInput = z.input<typeof CallPolicyInputSchema>;

/** 调用策略判定结果。 */
export interface CallPolicyResult {
  /** 无任何 `reasons` 且不需要审批时才为真。 */
  allowed: boolean;
  /** 逐条拒绝原因，英文短语，仅用于日志与排查，不是用户文案。 */
  reasons: string[];
  /** 是否需要人工审批：上游标记或存在拒绝原因都会置真。 */
  requiresApproval: boolean;
  /** 审批截止时间戳（毫秒，`Date.now()` 口径），不需要审批时为 `null`。 */
  approvalDeadlineMs: number | null;
}

// ── 预算检查输入 schema ──────────────────────────────────────────────────────────

/** 预算充足性检查输入。 */
export const BudgetCheckInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    /** 关联的操作 id；`null` 表示还没落到具体操作。 */
    operationId: PlanIdSchema.nullable().default(null),
    /** 本次预估费用，单位与 `budgetView` 的 `*Minor` 一致。 */
    estimatedCostMinor: z.number().int().nonnegative(),
    /** 当前预算视图（已预留、已发生、是否含未知金额）。 */
    budgetView: BudgetViewSchema,
    /** 硬上限，单位同上；`null` 表示不设硬上限，此时只回报剩余预算为 `null`。 */
    hardCapMinor: z.number().int().nonnegative().nullable().default(null),
  })
  .strict();
export type BudgetCheckInput = z.input<typeof BudgetCheckInputSchema>;

/** 预算检查结果。 */
export interface BudgetCheckResult {
  sufficient: boolean;
  issues: string[];
  /** 剩余可用额度（同 `*Minor` 单位）；不设硬上限或金额未知时为 `null`。 */
  remainingBudget: number | null;
}

// ── 准入核心判定 ─────────────────────────────────────────────────────────────────

/**
 * 判定「能不能连」：一条边在两端节点之间是否合法，不考虑目标操作是否真的可调用。
 *
 * 检查内容：自环；执行类边（`depends_on`、`review_required`）两端必须是可执行类别
 * （`operation`/`workflow`/`gate`）；数据边要有方向正确的输入输出端口且媒体类型兼容
 * （任一侧为 `any` 时放行）；`contains` 边只允许 workflow 作为源、只能包含
 * `operation`/`gate`/`group`/`resource`。
 * 入参的端口只用到 `portId`/`mediaType`/`direction`，调用方可以只取这三项。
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

  // 1. 自环：自己连自己会让 DAG 直接成环，先挡掉
  if (input.sourceNodeId === input.targetNodeId) {
    issues.push("Self-loop edges are not allowed");
    return { connectable: false, issues };
  }

  // 2. 资源与分组节点不参与执行调度，不能出现在执行类边的任一端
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

  // 3. 数据边：校验端口方向与媒体类型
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

    // 媒体类型兼容：`any` 表示通配，两端都不是 `any` 时必须完全相等
    if (input.sourcePort && input.targetPort) {
      const sourceMedia = input.sourcePort.mediaType;
      const targetMedia = input.targetPort.mediaType;
      if (sourceMedia !== "any" && targetMedia !== "any" && sourceMedia !== targetMedia) {
        issues.push(`Media type mismatch: "${sourceMedia}" cannot connect to "${targetMedia}"`);
      }
    }
  }

  // 4. contains 边表示层级归属：只有 workflow 能作为源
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
 * 判定「能不能调」：结合权限、额度与能力注册情况，判断目标操作现在能否真的派发。
 *
 * 与边的连通性无关：节点可能连得上但调不动（策略、预算、审批门，D-018）。
 * 资源/分组类别直接判不可调用并提前返回，不再堆其他问题；其余检查会把所有问题都收集完。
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

  // 1. 资源/分组节点没有可执行语义，提前返回，避免下游看到一串无关问题
  if (input.operationCategory === "resource" || input.operationCategory === "group") {
    issues.push(`Nodes of category "${input.operationCategory}" are not callable`);
    return { callable: false, issues };
  }

  // 2. 必须显式拿到执行权限
  if (!input.permissions.canExecute) {
    issues.push("User does not have execute permission");
  }

  // 3. 操作种类白名单；列表为空表示不限
  if (
    input.operationKind &&
    input.permissions.allowedOperationKinds.length > 0 &&
    !input.permissions.allowedOperationKinds.includes(input.operationKind)
  ) {
    issues.push(`Operation kind "${input.operationKind}" is not in the user's allowed list`);
  }

  // 4. 类别白名单；列表为空表示不限
  if (
    input.permissions.allowedCategories.length > 0 &&
    !input.permissions.allowedCategories.includes(input.operationCategory)
  ) {
    issues.push(`Category "${input.operationCategory}" is not in the user's allowed categories`);
  }

  // 5. operation 类别必须有已注册的能力变体，且变体声明的种类要与请求一致
  if (input.operationCategory === "operation" && !input.capabilityVariant)
    issues.push("Operation requires a registered capability variant");
  if (input.capabilityVariant) {
    if (input.operationKind && input.capabilityVariant.operationKind !== input.operationKind) {
      issues.push(
        `Capability variant "${input.capabilityVariant.variantId}" does not support operation kind "${input.operationKind}"`,
      );
    }
  }

  // 6. 额度上限：任一侧为 0 都表示这条规则不生效（0 费用或未设上限）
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
 * 完整准入判定：连通性与可调用性各判一次，再叠加场景约束。
 *
 * 与 D-018 的口径一致——「能连」和「能调」是两个门，边合法不代表目标操作能派发。
 * 入参 schema 校验失败时两个门都判 false 并在 `issues` 里留下同一句说明，不回填部分结果；
 * 场景约束追加的是 issue 文本，因此最终 `connectable`/`callable` 由 issue 数量重算。
 */
export function checkOperationAdmission(input: AdmissionCheckInput): AdmissionResult {
  const parsed = AdmissionCheckInputSchema.safeParse(input);
  if (!parsed.success) {
    // schema 不通过时两个门都判 false：这里不再猜哪一门有问题，避免给出误导性结论。
    return {
      workflowId: input.workflowId,
      sourceNodeId: input.sourceNodeId,
      targetNodeId: input.targetNodeId,
      connectivity: { connectable: false, issues: ["Invalid admission input"] },
      callability: { callable: false, issues: ["Invalid admission input"] },
    };
  }

  const data = parsed.data;

  // 连通性：这条边能不能画。
  // （operationGraph.ts 里的 `validatePortCompatibility` 需要完整端口对象；这里只拿到
  // 端口元数据，所以用简化检查。）
  const connectivity = checkEdgeConnectability({
    edgeType: data.edgeType ?? "data",
    sourceNodeId: data.sourceNodeId,
    targetNodeId: data.targetNodeId,
    sourceCategory: data.sourceCategory,
    targetCategory: data.targetCategory,
    sourcePort: data.sourcePort,
    targetPort: data.targetPort,
  });

  // 可调用性：目标操作能不能派发
  const callability = checkOperationCallability({
    permissions: data.permissions,
    capabilityVariant: data.capabilityVariant,
    operationKind: data.operationKind,
    operationCategory: data.targetCategory,
    estimatedCostMinor: data.estimatedCostMinor,
  });

  // 场景约束只在提供时生效：类别/种类各查一次白名单，图规模超限算连通性问题。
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
  // 布尔量按追加后的 issue 列表重算，否则场景约束加的问题不会反映到结论里。
  callability.callable = callability.issues.length === 0;
  return {
    workflowId: data.workflowId,
    sourceNodeId: data.sourceNodeId,
    targetNodeId: data.targetNodeId,
    connectivity,
    callability,
  };
}

// ── 调用策略评估 ─────────────────────────────────────────────────────────────────

/**
 * 评估调用方是否有额度、审批与权限来派发操作，即 D-018 的调用策略门。
 *
 * 判定只收集拒绝原因，不阻断：`reasons` 非空或上游要求审批时 `requiresApproval` 为真，
 * 审批截止时间固定为当前时刻起 24 小时（时间戳，单位毫秒）。输入 schema 不通过时返回
 * `invalid_input`，不返回结果对象。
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

  // 身份不一致说明调用方拿的不是自己的权限快照，直接记为拒绝原因
  if (data.callerUserId !== data.permissions.userId)
    reasons.push("Caller identity does not match permissions");
  if (data.category === "resource" || data.category === "group")
    reasons.push("Node category is not executable");
  // 1. 执行权限
  if (!data.permissions.canExecute) {
    reasons.push("User does not have execute permission for this workflow");
  }

  // 2. 操作种类白名单（空列表 = 不限）
  if (
    data.permissions.allowedOperationKinds.length > 0 &&
    !data.permissions.allowedOperationKinds.includes(data.operationKind)
  ) {
    reasons.push(`Operation kind "${data.operationKind}" is not permitted for this user`);
  }

  // 3. 类别白名单（空列表 = 不限）
  if (
    data.permissions.allowedCategories.length > 0 &&
    !data.permissions.allowedCategories.includes(data.category)
  ) {
    reasons.push(`Category "${data.category}" is not permitted for this user`);
  }

  // 4. 免审批额度上限（任一侧为 0 表示该规则不生效）
  if (
    data.estimatedCostMinor > 0 &&
    data.permissions.budgetApprovalLimit > 0 &&
    data.estimatedCostMinor > data.permissions.budgetApprovalLimit
  ) {
    reasons.push(
      `Estimated cost ${data.estimatedCostMinor} exceeds approval limit ${data.permissions.budgetApprovalLimit}`,
    );
  }

  // 5. 审批要求：上游标记或任意一条拒绝原因都会触发人工审批
  const requiresApproval = data.requiresApproval || reasons.length > 0;

  return productionOk({
    allowed: reasons.length === 0 && !requiresApproval,
    reasons,
    requiresApproval,
    approvalDeadlineMs: requiresApproval ? Date.now() + 24 * 60 * 60 * 1000 : null,
  });
}

// ── 预算检查 ───────────────────────────────────────────────────────────────────

/**
 * 检查预算是否够本次操作。
 *
 * 先按共享的 `checkBudgetHardCap`（productionRun 口径）判硬上限，再判「已预留 + 已发生 +
 * 本次预估」是否越过硬上限。`hardCapMinor` 为 `null` 表示不设硬上限：只要没有「未知金额」
 * 就算充足，剩余额度返回 `null`（没有上限可减）。金额含未知项时会拒绝，因为此时硬上限
 * 无法可靠执行。
 * 输入 schema 不通过时返回 `invalid_input`。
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

  // 1. 先过共享的硬上限判定；失败时剩余额度夹到不小于 0，避免把负数当余额展示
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

  // 2. 预估费用也要能塞进剩余额度（不设硬上限时跳过）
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

  // 3. 有未知金额时硬上限不能可靠执行，宁可拒绝也不放行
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
 * 单条边的纯连通性校验，复用 operationGraph.ts 的端口兼容判定；返回问题列表，空数组表示可连。
 *
 * 这是 D-018 里「能否连边」的那一半。端口对象由调用方解析好传进来，本函数不查库；
 * 只有 `data` 类型的边才做端口判定，其他类型的边只看自环。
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
