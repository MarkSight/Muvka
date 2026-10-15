/**
 * 工作流运行的协调层：把工作流 DAG 定义接到实际执行上。
 *
 * 负责：
 * - 工作流运行生命周期（running / paused / completed / cancelled / blocked）
 * - 节点运行状态机（waiting_dependencies / ready / running / succeeded / failed / exhausted /
 *   cancelled / blocked）
 * - DAG 就绪判定（join、条件分支、叶子聚合）
 * - 桥接到既有的 `productionOperations` 执行机制
 * - H3/Seedance 原生音画合并生成的运行状态追踪
 *
 * 数据通道：`workflowDefinitions`/`operationNodeRevisions` 给出图定义 → 本模块写
 * `productionRuns`（一行一个运行）与 `productionOperations`（一行一次节点尝试），图快照写进
 * `productionEvents` 的 `run_started` 事件；节点状态不另存，由 `operationReadModel` 从这些行
 * 现算。
 * 隔离：运行记录都带 `projectId`；启动时校验上下文项目与命令项目一致，推进时只认记录上的
 * `projectId`，跨项目等同「运行不存在」。
 * 并发：写路径全部在事务里，并用 CAS（比较运行 `revision` 或操作行的 `state`）挡住并发推进。
 * 幂等：启动按 `requestId` + `requestHash` 去重；同一结果重复推进直接复用已有状态，同一尝试
 * 给出不同结果报 `invalid_transition`。
 * note 节点（category `note`）是自由批注，不参与 DAG 调度：不计入就绪判定，启动时直接登记
 * 一条 `succeeded` 占位操作，避免挂图批注挡住执行。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import { createHash } from "node:crypto";

import type { DbTransaction, MarkArtLandDb } from "@markartland/db";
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
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendRunEvent } from "./dataObjects/productionRunCommands";

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 工作流运行 id 的前缀，对应 `productionRuns` 里的一行。 */
const WORKFLOW_RUN_PREFIX = "wfr";

/** 工作流节点操作键的前缀，对应 `productionOperations` 里的一行。 */
const WF_NODE_OP_PREFIX = "wf_node";

/** 工作流运行写进 `productionRuns.scenario` 的场景标记。 */
const WORKFLOW_SCENARIO = "workflow" as const;

/** 节点失败后的最大尝试次数，超过即判 `exhausted`。 */
const DEFAULT_MAX_ATTEMPTS = 3;

const ProductionSubmissionIdentitySchema = z
  .object({
    operationId: z.string().min(1),
    projectId: z.string().min(1),
    taskId: z.string().min(1).nullable(),
  })
  .strict();

/** 提交前持久化未知标记；同操作、项目、任务及活动状态 CAS 只准入一次。 */
export function claimProductionOperationSubmission(db: MarkArtLandDb, raw: unknown): boolean {
  const parsed = ProductionSubmissionIdentitySchema.safeParse(raw);
  if (!parsed.success) return false;
  const input = parsed.data;
  return (
    db
      .update(productionOperations)
      .set({ remoteHandle: `submission_unknown:${input.operationId}`, updatedAt: now() })
      .where(
        and(
          eq(productionOperations.id, input.operationId),
          eq(productionOperations.projectId, input.projectId),
          input.taskId === null
            ? isNull(productionOperations.taskId)
            : eq(productionOperations.taskId, input.taskId),
          isNull(productionOperations.remoteHandle),
          inArray(productionOperations.state, ["queued", "running"]),
        ),
      )
      .run().changes === 1
  );
}

/** 只有明确未受理才清除原未知标记；真实回执与其它任务身份不受影响。 */
export function clearRejectedProductionSubmission(db: MarkArtLandDb, raw: unknown): boolean {
  const parsed = ProductionSubmissionIdentitySchema.safeParse(raw);
  if (!parsed.success) return false;
  const input = parsed.data;
  return (
    db
      .update(productionOperations)
      .set({ remoteHandle: null, updatedAt: now() })
      .where(
        and(
          eq(productionOperations.id, input.operationId),
          eq(productionOperations.projectId, input.projectId),
          input.taskId === null
            ? isNull(productionOperations.taskId)
            : eq(productionOperations.taskId, input.taskId),
          eq(productionOperations.remoteHandle, `submission_unknown:${input.operationId}`),
        ),
      )
      .run().changes === 1
  );
}

// ── note 节点辅助：不参与 DAG 的自由批注（E04） ───────────────────────────────────────────

/**
 * 把 note 节点（category `note`）从可执行节点里择出来。
 *
 * note 节点是自由批注，不得参与 DAG 调度、边校验与就绪判定；它们会被直接当成「已完成」且
 * 不产生真实操作。
 *
 * @param nodeIds 图里的全部节点 id
 * @param latestNodeMap 节点 id → `{ category }`，取自各节点最新修订
 * @returns `[可执行节点、note 节点]`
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
 * 为每个 note 节点登记一条 `succeeded` 占位操作，让运行把它们当成已完成而不执行任何东西。
 * 占位行的 `attempt` 为 0，因此不会被当成真实尝试去推进。
 */
function registerNoteNodePlaceholders(
  db: MarkArtLandDb | DbTransaction,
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

// ── 输入 schema ────────────────────────────────────────────────────────────────

/** 启动工作流运行的输入；`requestId` 是幂等键。 */
export const StartWorkflowRunInputSchema = z
  .object({
    projectId: PlanIdSchema,
    /** 工作流定义 id。 */
    workflowRevisionId: PlanIdSchema,
    /** 工作流定义修订号，写进运行记录并与定义当前修订比对。 */
    workflowRevision: NonNegativeIntSchema,
    label: z.string().max(120).default(""),
    /** 图内节点 id；1～500 个，必须都能在工作流修订里找到。 */
    nodeIds: z.array(PlanIdSchema).min(1).max(500),
    /** 图内边；最多 2000 条，带上限是防超大图拖垮事务。 */
    edges: z.array(OperationEdgeSchema).max(2000),
    /** 幂等键：同项目内同一 `requestId` 只能对应同一份输入。 */
    requestId: z.string().min(1).max(200),
    actor: z.string().min(1).max(200),
  })
  .strict();
export type StartWorkflowRunInput = z.infer<typeof StartWorkflowRunInputSchema>;

/** 推进单个节点（节点完成时调用）的输入。 */
export const AdvanceNodeRunInputSchema = z
  .object({
    runId: PlanIdSchema,
    completedNodeId: PlanIdSchema,
    /** 本次完成结果；`exhausted` 表示重试次数已用尽。 */
    outcome: z.enum(["succeeded", "failed", "exhausted"]),
    /** 调用方读到的运行修订号，用于 CAS；与库中不一致即报版本冲突。 */
    expectedRunRevision: NonNegativeIntSchema,
    actor: z.string().min(1).max(200),
    /** 失败时的错误码，最长 80 字符；成功时为 `null`。 */
    errorCode: z.string().max(80).nullable().default(null),
    /** 失败原因，最长 2000 字符；成功时为 `null`。 */
    errorMessage: z.string().max(2000).nullable().default(null),
  })
  .strict();
export type AdvanceNodeRunInput = z.infer<typeof AdvanceNodeRunInputSchema>;

/** 取运行摘要的输入。 */
export const GetWorkflowRunSummaryInputSchema = z
  .object({
    runId: PlanIdSchema,
  })
  .strict();
export type GetWorkflowRunSummaryInput = z.infer<typeof GetWorkflowRunSummaryInputSchema>;

// ── 输出类型 ───────────────────────────────────────────────────────────────────

/** 单个节点的运行状态。 */
export interface WorkflowRunNodeState {
  nodeId: string;
  state: NodeRunState;
  /** 该节点已产生的尝试数；没有操作记录时为 0。 */
  attemptCount: number;
  /** 最后一次失败的错误信息；当前实现恒为 `null`（错误留在事件里）。 */
  lastError: string | null;
}

/** 一次工作流运行的完整状态（图 + 各节点状态）。 */
export interface WorkflowRunState {
  runId: string;
  workflowId: string;
  workflowRevision: number;
  /** 隔离边界，取自运行记录。 */
  projectId: string;
  status: RunStatus;
  /** 运行修订号，每次 CAS 更新 +1。 */
  revision: number;
  nodeIds: string[];
  edges: OperationEdge[];
  nodeStates: WorkflowRunNodeState[];
  /** 运行创建时间戳，毫秒。 */
  createdAtMs: number;
  /** 运行最后更新时间戳，毫秒。 */
  updatedAtMs: number;
}

/** 运行摘要：不返回图，只给状态与计数。 */
export interface WorkflowRunSummary {
  runId: string;
  status: RunStatus;
  /** 由节点状态聚合出的结论，与 `status` 不是同一维度。 */
  workflowStatus: "succeeded" | "partial_failed" | "failed" | "cancelled" | "waiting";
  totalNodes: number;
  succeededNodes: number;
  failedNodes: number;
  /** `ready` 与 `waiting_dependencies` 都算在这里。 */
  waitingNodes: number;
  runningNodes: number;
  blockedNodes: number;
  nodeStates: { nodeId: string; state: NodeRunState }[];
}

/** 一次推进的结果。 */
export interface AdvanceNodeRunResult {
  runState: WorkflowRunState;
  /** 本次推进后新登记操作的节点（图暂停时不登记，列表为空）。 */
  newlyReadyNodes: string[];
  workflowStatus: string;
}

// ── 操作键辅助 ──────────────────────────────────────────────────────────────────

/**
 * 拼一次工作流节点尝试的操作键：`wf_node::<runId>::<nodeId>::<attempt>`。
 * 键里带 runId 与 attempt，因此同一次运行的多次尝试各占一行，不会互相覆盖。
 */
export function workflowNodeOperationKey(runId: string, nodeId: string, attempt: number): string {
  return [WF_NODE_OP_PREFIX, runId, nodeId, String(attempt)].join("::");
}

/**
 * 把工作流节点操作键解析回三段；格式不符时返回 `null`。
 * 只接受四段、前缀 `wf_node`、attempt 是 ≥1 的十进制整数（不接受 `0`、前导零与指数写法）。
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

// ── DAG 图工具（纯函数，无副作用） ──────────────────────────────────────────────────────

/** 只保留参与执行调度的边；`data`/`contains` 这类结构性边不决定执行顺序。 */
function executionEdges(edges: OperationEdge[]): OperationEdge[] {
  return edges.filter((e) => isExecutionEdge(e.type as Parameters<typeof isExecutionEdge>[0]));
}

/**
 * 按执行边算出每个节点的前驱列表（哪些节点必须先完成）。
 * 图里没出现的节点也会拿到空数组，调用方不用再判 `undefined`。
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

/** 按执行边算出每个节点的后继列表（谁在等它完成）。 */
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
 * 找根节点：没有入向执行边的节点，即可以立即开始的那些。
 */
export function findRootNodes(nodeIds: string[], edges: OperationEdge[]): string[] {
  const predecessors = computePredecessors(nodeIds, edges);
  return nodeIds.filter((id) => (predecessors.get(id)?.length ?? 0) === 0);
}

/**
 * 找叶子节点：没有出向执行边的节点。
 * 工作流是否成功以叶子节点的状态为准（见 {@link computeWorkflowStatus}）。
 */
export function findLeafNodes(nodeIds: string[], edges: OperationEdge[]): string[] {
  const successors = computeSuccessors(nodeIds, edges);
  return nodeIds.filter((id) => (successors.get(id)?.length ?? 0) === 0);
}

/**
 * 评估 DAG，算出每个节点当前的状态。
 *
 * @param nodeIds 图里的全部节点 id
 * @param edges 图里的全部边
 * @param operationStates 节点 id → 当前操作状态（还没操作时为 `null`）
 * @param maxAttempts 节点 id → 判 `exhausted` 前的最大尝试次数；缺省 {@link DEFAULT_MAX_ATTEMPTS}
 *
 * 判定规则（D-006、D-007）：
 * - 无前驱且没有操作记录 → `ready`
 * - 前驱全部成功且自己没有操作记录 → `ready`
 * - 有前驱失败/重试耗尽/被取消/被阻塞，且连边不是条件边 → `blocked`
 * - 还有前驱在跑 → `waiting_dependencies`
 * - 有失败的操作记录但还有重试次数 → `failed`；次数用尽 → `exhausted`
 * - 有正在跑的操作 → `running`
 *
 * 遍历按拓扑序推进，因此传递性的失败判定与入参顺序无关。
 */
export function evaluateDagReadiness(
  nodeIds: string[],
  edges: OperationEdge[],
  operationStates: Map<string, { state: string; attempt: number } | null>,
  maxAttempts: Map<string, number> = new Map(),
): Map<string, NodeRunState> {
  const predecessors = computePredecessors(nodeIds, edges);
  const result = new Map<string, NodeRunState>();

  // 第一遍：按操作记录定基础状态
  for (const nodeId of nodeIds) {
    const op = operationStates.get(nodeId);
    // 没有传 maxAttempts 时统一按 3 次；节点自身配置优先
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
        // 还有重试余额就是 failed（可再试），否则 exhausted
        result.set(nodeId, op.attempt >= maxRetries ? "exhausted" : "failed");
        break;
      case "exhausted":
        result.set(nodeId, "exhausted");
        break;
      default:
        // 未知状态按「等在依赖上」处理，不误判成可执行
        result.set(nodeId, "waiting_dependencies");
    }
  }

  // 按拓扑序推进：先算出处理顺序，传递性失败才不受入参顺序影响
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
      // 没有前驱且没有操作记录：可以开始
      result.set(nodeId, "ready");
      continue;
    }

    let allSucceededOrSkipped = true;
    let anyBlocking = false;

    for (const predId of preds) {
      const predState = result.get(predId);

      if (predState === "succeeded") continue;

      // 前驱还在进行中
      if (
        predState === "ready" ||
        predState === "running" ||
        predState === "waiting_dependencies"
      ) {
        allSucceededOrSkipped = false;
        continue;
      }

      // 前驱失败：只有连边带条件（`condition` 非空）时才算「非阻塞」，允许继续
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
        // 取消与阻塞没有条件边豁免，一律视为阻塞
        allSucceededOrSkipped = false;
        anyBlocking = true;
      }
    }

    if (allSucceededOrSkipped) {
      result.set(nodeId, "ready");
    } else if (anyBlocking) {
      result.set(nodeId, "blocked");
    }
    // 其余情况保持 waiting_dependencies
  }

  return result;
}

/**
 * 把节点状态聚合成工作流级结论（D-006）。
 *
 * - `succeeded`：全部叶子节点成功，所有门也满足。
 * - `partial_failed`：必要节点成功，但可选分支失败。
 * - `failed`：有节点失败或重试耗尽。
 * - `cancelled`：工作流被取消。
 * - `waiting`：还有节点在跑或等依赖。
 *
 * 判定顺序有优先级：取消 > 重试耗尽 > 失败（无进行中）> 部分失败 > 阻塞 > 等待；
 * 全部终态时再看叶子节点是否都成功，否则算部分失败。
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

  // 优先级判定：取消与重试耗尽最硬，其次才是失败/部分失败/阻塞/等待
  if (hasCancelled) return "cancelled";
  if (hasExhausted) return "failed";
  if (hasFailed && !hasRunning && !hasWaiting) return "failed";
  if (hasFailed && (hasRunning || hasWaiting)) return "partial_failed";
  if (hasBlocked && !hasRunning && !hasWaiting) return "failed";
  if (hasRunning || hasWaiting) return "waiting";

  // 全部终态：叶子节点都成功才算整体成功，否则算部分失败
  const allLeavesSucceeded = leafNodeIds.every((id) => nodeStates.get(id) === "succeeded");
  return allLeavesSucceeded ? "succeeded" : "partial_failed";
}

/**
 * 把推进结果映射成生产操作的状态字符串。
 * 三个取值与 `outcome` 一一对应，保留这层是为了让「完成结果」与「落库状态」两套词表各自演化。
 */
function outcomeToOperationState(
  outcome: "succeeded" | "failed" | "exhausted",
): "succeeded" | "failed" | "exhausted" {
  return outcome;
}

// ── 桥接辅助：落到既有表 ─────────────────────────────────────────────────────────────

/**
 * 从 `run_started` 事件读图快照；事件缺失、载荷不合法或节点为空时返回 `null`。
 * 图在启动时冻结进事件，之后不再变动，所以这里可以直接当事实来源用。
 */
function readGraphSnapshot(
  db: MarkArtLandDb | DbTransaction,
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
 * 节点就绪时登记一条生产操作，把 DAG 协调层接到既有执行系统上。
 * `inputHash` 直接用操作键填充（同一运行同一节点同一尝试只会有一行），初始状态 `registered`。
 */
function registerWorkflowNodeOperation(
  db: MarkArtLandDb | DbTransaction,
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
 * 读取一次运行下的全部操作记录，整理成「节点 → 最新尝试状态」。
 * 同一个节点有多行时取 `attempt` 最大的一行；没有记录的节点值为 `null`。
 */
function loadNodeOperationStates(
  db: MarkArtLandDb | DbTransaction,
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
 * 用运行记录和它的图拼出 {@link WorkflowRunState}。
 * 节点状态用 `evaluateDagReadiness` 现算；`lastError` 恒为 `null`（错误信息留在事件里，
 * 这里不回读事件）。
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

// ── 协调函数 ───────────────────────────────────────────────────────────────────

/**
 * 启动一次工作流运行的实现体（必须在事务里调用）。
 *
 * 步骤：输入校验与项目一致性 → 幂等检查 → 校验工作流定义与修订号 → 校验图引用的节点都存在
 * 且未归档 → 剔除 note 节点、查环、拒绝条件边 → 写 `productionRuns` 与冻结图快照的
 * `run_started` 事件 → 给 root 节点登记操作 → 重读记录拼出运行状态。
 * 幂等：同项目内 `requestId` 相同且请求内容摘要一致时直接返回已有运行（`reused: true`）；
 * 内容不同报 `version_conflict`。条件边暂无求值器，一律报
 * `invalid_input`（不能静默忽略）。
 * 隔离：`context.projectId` 与命令里的 `projectId` 不一致时报 `invalid_input`。
 */
function startWorkflowRunInTransaction(
  db: MarkArtLandDb | DbTransaction,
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
  // 幂等键的内容摘要：requestId 相同但内容不同时必须报冲突，不能复用旧运行
  const requestHash = createHash("sha256").update(JSON.stringify(cmd)).digest("hex");

  // 隔离：上下文项目与命令项目必须一致
  if (context.projectId && context.projectId !== cmd.projectId) {
    return domainFailure("invalid_input", "context projectId does not match the command", {
      retryable: false,
    });
  }

  // 幂等检查：同项目 + 同 requestId 已存在时，内容一致就直接复用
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
  // 把 note 节点从 DAG 调度里剔除（E04）
  // ---------------------------------------------------------------

  // 从最新修订建一张节点类别表
  const nodeCategoryMap = new Map<string, { category: string }>();
  for (const node of nodes) {
    const latestNode = latest.get(node.operationId);
    if (!latestNode) continue;
    if (!nodeCategoryMap.has(node.operationId)) {
      nodeCategoryMap.set(node.operationId, { category: latestNode.category });
    }
  }

  const [executableNodeIds, noteNodeIds] = separateNoteNodes(cmd.nodeIds, nodeCategoryMap);

  // DAG 校验只看可执行节点
  if (!detectCycle(executableNodeIds, cmd.edges).valid)
    return domainFailure("invalid_input", "workflow execution graph contains a cycle");
  // 条件边需要已落库的求值结果，现在没有，宁可报错也不静默忽略条件
  if (cmd.edges.some((edge) => edge.condition !== null))
    return domainFailure("invalid_input", "conditional execution is not yet supported");

  const runId = newId(WORKFLOW_RUN_PREFIX);
  const at = now();

  // 写工作流运行背后的 productionRuns 行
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

  // 把图快照冻结成不可变的 run_started 事件
  // 这里冻结的是完整节点列表（含 note 节点），否则图上渲染不出批注，尽管它们不执行。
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

  // 给 note 节点登记 `succeeded` 占位操作，它们在运行状态里显示为已完成但不执行
  if (noteNodeIds.length > 0) {
    registerNoteNodePlaceholders(db, cmd.projectId, runId, noteNodeIds, at);
  }

  // 初始就绪判定只跑可执行节点
  const operationStates = new Map<string, { state: string; attempt: number } | null>();
  for (const nodeId of executableNodeIds) operationStates.set(nodeId, null);

  const computedStates = evaluateDagReadiness(
    executableNodeIds,
    cmd.edges as OperationEdge[],
    operationStates,
  );

  // 给所有就绪（root）节点登记第 1 次尝试的操作
  for (const nodeId of executableNodeIds) {
    if (computedStates.get(nodeId) === "ready") {
      registerWorkflowNodeOperation(db, cmd.projectId, runId, nodeId, 1);
    }
  }

  // 重读运行记录，拿到落库后的修订号
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) {
    return domainFailure("operation_failed", "workflow run vanished after insert");
  }

  // 拼出完整运行状态（含 note 节点）
  const opStates = loadNodeOperationStates(db, runId, cmd.nodeIds);
  const runState = buildRunState(run, cmd.nodeIds, cmd.edges as OperationEdge[], opStates);

  return domainSuccess(runState);
}

/**
 * 推进工作流 DAG 的实现体（必须在事务里调用）。
 *
 * 节点完成时调用：写回该尝试的终态、重算 DAG、给新就绪的节点登记操作、按聚合结论推进运行
 * 状态。
 * 幂等与冲突：同一尝试、同一结果重复推进返回 `reused: true`；已终态的尝试给出不同结果报
 * `invalid_transition`；`expectedRunRevision` 与库中不一致或 CAS 更新影响 0 行时报
 * `version_conflict`（可重试）。终态运行（completed/cancelled）拒绝推进。
 * 隔离：先按 `runId` 查运行，再校验 `context.projectId` 与该记录一致，不一致按
 * `not_found` 处理，不泄露存在性。
 */
function advanceNodeRunInTransaction(
  db: MarkArtLandDb | DbTransaction,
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

  const run = db.select().from(productionRuns).where(eq(productionRuns.id, cmd.runId)).get();
  if (!run) return domainFailure("not_found", "workflow run not found");
  // 隔离：上下文项目与运行记录不符时按不存在处理，不透露运行是否存在
  if (context.projectId && context.projectId !== run.projectId) {
    return domainFailure("not_found", "workflow run not found");
  }

  // CAS：调用方必须带着自己读到的修订号来，避免覆盖别人的推进
  if (run.revision !== cmd.expectedRunRevision) {
    return domainFailure("version_conflict", "workflow run revision changed", {
      retryable: true,
      details: { currentRevision: run.revision },
    });
  }

  // 终态运行不能再推进
  if (run.status === "completed" || run.status === "cancelled") {
    return domainFailure("invalid_transition", "workflow run is in a terminal state", {
      retryable: false,
    });
  }

  // 从 run_started 事件读图快照
  const graph = readGraphSnapshot(db, cmd.runId);
  if (!graph) {
    return domainFailure("operation_failed", "workflow run graph snapshot not found");
  }

  const { nodeIds, edges } = graph;

  // note 节点不在执行 DAG 里。万一走到推进路径，直接返回当前状态：
  // 它们的占位操作一开始就是 `succeeded`，永远不需要推进。
  const noteCheck = db
    .select()
    .from(operationNodeRevisions)
    .where(and(eq(operationNodeRevisions.operationId, cmd.completedNodeId)))
    .get();
  if (noteCheck?.category === "note") {
    return domainSuccess(
      {
        runState: buildRunState(
          run,
          nodeIds,
          edges,
          loadNodeOperationStates(db, cmd.runId, nodeIds),
        ),
        newlyReadyNodes: [],
        workflowStatus: computeWorkflowStatus(
          evaluateDagReadiness(nodeIds, edges, loadNodeOperationStates(db, cmd.runId, nodeIds)),
          findLeafNodes(nodeIds, edges),
        ),
      },
      [],
      { reused: true },
    );
  }

  // 写回已完成节点的操作状态；操作键按该节点当前 attempt 拼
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
  // 已终态的尝试不允许改写结果：换个结果重放会破坏事件与状态的一致性
  if (
    ["succeeded", "failed", "exhausted", "cancelled"].includes(opTarget.state) &&
    opTarget.state !== cmd.outcome
  )
    return domainFailure(
      "invalid_transition",
      "attempt already completed with a different outcome",
    );
  // 同结果重复推进：不重复登记下游节点，直接复用当前状态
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
      // CAS 写：WHERE 里带上读到的旧 state，并发推进时只有一个能改成功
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

  // 重读全部操作状态，重新评估 DAG 就绪
  const operationStates = loadNodeOperationStates(db, cmd.runId, nodeIds);
  const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);

  // 新就绪的节点：状态为 `ready` 但还没有操作记录
  const newlyReadyNodes: string[] = [];
  for (const nodeId of nodeIds) {
    const state = computedStates.get(nodeId);
    const existingOp = operationStates.get(nodeId);
    // 运行暂停时不登记新操作，等恢复后再推进
    if (run.status !== "paused" && state === "ready" && !existingOp) {
      newlyReadyNodes.push(nodeId);
    }
  }

  // 给新就绪节点登记第 1 次尝试
  for (const readyNodeId of newlyReadyNodes) {
    registerWorkflowNodeOperation(db, run.projectId, cmd.runId, readyNodeId, 1);
  }

  // 聚合工作流级结论
  const leafIds = findLeafNodes(nodeIds, edges);
  const workflowStatus = computeWorkflowStatus(computedStates, leafIds);

  // 推出下一步运行状态：暂停保持暂停；成功→完成；失败→阻塞（等人处理）；取消→取消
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

  // CAS 更新运行状态：WHERE 带旧 revision，影响 0 行说明期间被别人推进过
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

  // 状态真的变了才补事件；阻塞等中间态没有对应的完成/取消事件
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

  // 重读更新后的运行，拼出返回结果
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
 * 取一次工作流运行的聚合摘要。
 *
 * 返回运行状态、工作流级结论与各状态节点计数，不返回图本身，也不写任何数据。
 * 失败语义：运行不存在报 `not_found`；图快照缺失报 `operation_failed`（运行行在但事件丢了，
 * 属于数据不一致而不是调用方的问题）。
 * 说明：只按 `runId` 查询，没有 `projectId` 参数；调用方必须先自行确认该运行可被当前用户
 * 访问（路由层用 `requireProject` 做隔离）。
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

  // 按状态计数；取消被计入 failed（对外表现为失败的一类）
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
/**
 * 在事务里启动工作流运行；业务逻辑见 {@link startWorkflowRunInTransaction}。
 *
 * 事务的写法：领域失败要回滚，但 `db.transaction` 不能靠返回值表达失败，所以先把失败结果存到
 * 闭包变量、再抛一个局部 Symbol；`catch` 里把它还原成领域失败返回。其他异常原样抛出，
 * 不做包装。
 */
export function startWorkflowRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<WorkflowRunState> {
  const aborted = Symbol("domain rollback");
  let failure: DomainResult<WorkflowRunState> | undefined;
  try {
    return db.transaction((tx) => {
      const result = startWorkflowRunInTransaction(tx, context, input);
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

/**
 * 在事务里推进工作流 DAG；业务逻辑见 {@link advanceNodeRunInTransaction}。
 *
 * 回滚手法与 {@link startWorkflowRun} 相同：抛局部 Symbol 触发回滚，再把失败结果还原返回。
 */
export function advanceNodeRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<AdvanceNodeRunResult> {
  const aborted = Symbol("domain rollback");
  let failure: DomainResult<AdvanceNodeRunResult> | undefined;
  try {
    return db.transaction((tx) => {
      const result = advanceNodeRunInTransaction(tx, context, input);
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

// ── 原生音画追踪（E04） ────────────────────────────────────────────────────────────

/**
 * 判断一个操作种类是否属于原生音画合并生成（H3 FL2VA/Ref2VA、Seedance 文本/参考等）。
 *
 * 原生音画操作一次产出同时含视频与音频，与遗留的拆分管线（TTS + 对口型 + 视频，各产出一种
 * 模态）相对。
 * `video.generate` 同时覆盖遗留的纯视频与新的原生音画，具体区分要靠部署绑定的能力快照和
 * 有没有音频参考素材；`null`/空值一律返回 `false`。
 */
export function isNativeAudioVideoKind(kind: string | null | undefined): boolean {
  if (!kind) return false;
  switch (kind) {
    case "video.generate.native":
    case "video.generate":
      // `video.generate` 既可能是遗留的纯视频，也可能是原生音画；
      // 区分依据是部署绑定的能力快照与有没有音频参考素材。
      return true;
    case "audio.generate":
      return true;
    default:
      return false;
  }
}

/**
 * 判断一个任务类型名是否对应原生音画生成步骤，用于运行状态追踪与产物校验。
 * 入参是任务/步骤类型名（例如 `generate_media`、`repair_media`），与
 * {@link isNativeAudioVideoKind} 读的操作种类不是同一套词表。
 */
export function isNativeAudioVideoOperation(operationType: string): boolean {
  return operationType === "generate_media" || operationType === "repair_media";
}

/**
 * 判断一次运行是否有原生音画产物：只要有任一已成功的叶子操作属于原生音画生成即为真。
 *
 * 下游（compose、deliver）据此决定产物是否已自带音轨、还需不需要单独处理音频。
 * 只看 `succeeded` 的操作；没有成功操作时返回 `false`。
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
