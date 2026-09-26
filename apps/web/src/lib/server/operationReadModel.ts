/**
 * 操作图的统一读模型：把工作流定义与当前运行状态、节点明细、尝试历史、可用动作拼成视图。
 *
 * 数据通道：`workflowDefinitions`/`operationNodeRevisions`/`operationEdges`（图定义）、
 * `productionRuns`/`productionOperations`/`productionEvents`（运行事实）→ 本模块 → 画布与
 * 工作流页面。
 * 边界：全部是只读查询，不写库、不发起新操作。节点状态由 `operationRuns` 的纯函数从运行
 * 事实现算，本模块不另存一份状态，避免出现「副本与事实不一致」。
 * 隔离：每个查询都带 `projectId`，跨项目的数据取不到；`workflowId`/`operationId` 只作为
 * 项目内的定位键。
 * 性能（D-013）：目标规模 1000 资源 + 500 操作 + 2000 边；图校验 O(V+E)；视口只加载分页
 * 摘要，不把历史尝试全读进内存；缓存失效走 ProjectChange 事件。
 * 同构：节点类别/种类与 `packages/shared/operationNode` 同口径，改动时同步。
 * 历史：为「原生音画节点制作重塑」（T-E06-F01-039）扩展——加入视听创作方案的节点类别
 * （resource/operation/gate/group/note）与原生音画操作读模型；遗留节点类型
 * （tts_generation、video_lipsync、voice_binding）标为 legacyOnly，新图不得再创建。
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

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 单页最多返回的条数，schema 的 `limit` 上限也用它。 */
const MAX_PAGE_SIZE = 100;

/**
 * 按节点 id 过滤 `productionOperations`：节点键形如
 * `wf_node::<runId>::<nodeId>::<attempt>`，这里用 LIKE 匹配中间的 nodeId 段。
 * `nodeId` 里的 `!`、`%`、`_` 先转义并配 `ESCAPE '!'`，否则节点 id 中的通配符会把别的
 * 节点也捞进来。
 */
function nodeKeyFilter(nodeId: string) {
  const escaped = nodeId.replace(/[!%_]/g, (c) => `!${c}`);
  return sql`${productionOperations.operationKey} LIKE ${`wf!_node::%::${escaped}::%`} ESCAPE '!'`;
}

/** 请求未指定 `limit` 时的默认页大小。 */
const DEFAULT_PAGE_SIZE = 20;

// ── 输入与输出 schema ───────────────────────────────────────────────────────────

/** 取工作流视图的输入；`projectId` 是隔离边界，`workflowId` 只在项目内定位。 */
export const GetWorkflowViewInputSchema = z
  .object({
    workflowId: PlanIdSchema,
    projectId: PlanIdSchema,
    /** 是否加载图拓扑；关掉可以省掉节点与边的查询。 */
    includeGraph: z.boolean().default(true),
    /** 是否加载当前/最近一次运行状态；关掉可以省掉运行与事件查询。 */
    includeRunState: z.boolean().default(true),
  })
  .strict();
export type GetWorkflowViewInput = z.infer<typeof GetWorkflowViewInputSchema>;

/** 取单个操作（节点）视图的输入；`projectId` 是隔离边界。 */
export const GetOperationViewInputSchema = z
  .object({
    operationId: PlanIdSchema,
    projectId: PlanIdSchema,
  })
  .strict();
export type GetOperationViewInput = z.infer<typeof GetOperationViewInputSchema>;

/** 按操作记录 id 取单次尝试的输入；`projectId` 是隔离边界。 */
export const GetOperationAttemptInputSchema = z
  .object({
    attemptId: PlanIdSchema,
    projectId: PlanIdSchema,
  })
  .strict();
export type GetOperationAttemptInput = z.infer<typeof GetOperationAttemptInputSchema>;

/** 分页列出某节点尝试记录的输入。 */
export const ListOperationAttemptsInputSchema = z
  .object({
    operationId: PlanIdSchema,
    projectId: PlanIdSchema,
    /** 上一页返回的 `nextCursor`；`null` 表示从第一页开始。 */
    cursor: z.string().max(256).nullable().default(null),
    /** 本页条数，1～{@link MAX_PAGE_SIZE}，缺省 20。 */
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  })
  .strict();
export type ListOperationAttemptsInput = z.infer<typeof ListOperationAttemptsInputSchema>;

// ── 视听创作方案节点类别（T-E06-F01-039） ──────────────────────────────────────────────

/**
 * 视听创作方案操作图的节点类别。
 *
 * 在既有节点种类体系上扩展出重塑后的新节点类型：
 *
 * | 类别       | 子类型                                                            |
 * |------------|-------------------------------------------------------------------|
 * | resource   | reference_image、reference_video、reference_audio、plan_slice     |
 * | operation  | prepare、generate、assess、repair、compose、deliver               |
 * | gate       | material、model、review、quality                                   |
 * | group      | narrative_unit、batch                                             |
 * | note       | annotation、manual_mark                                           |
 *
 * 遗留专用类型（tts_generation、video_lipsync、voice_binding）沿用既有 kind 取值，但在新图
 * schema 里标记为 legacyOnly。
 */
export const CREATIVE_PLAN_CATEGORIES = ["resource", "operation", "gate", "group", "note"] as const;
export type CreativePlanCategory = (typeof CREATIVE_PLAN_CATEGORIES)[number];

/** `operation` 类节点下的操作子种类。 */
export const OPERATION_KINDS = [
  "prepare",
  "generate",
  "assess",
  "repair",
  "compose",
  "deliver",
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/** `gate` 类节点下的门子种类。 */
export const GATE_KINDS = ["material", "model", "review", "quality"] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** 原生音画生成的模式取值，覆盖 H3 与 Seedance 两条线的文本/参考/编辑/延长。 */
export type NativeAvMode =
  | "h3_fl2va"
  | "h3_ref2va"
  | "seedance_text"
  | "seedance_reference"
  | "seedance_edit"
  | "seedance_extend";

/**
 * 原生音画操作快照，在调用时冻结。对应设计文档 D-008 要求每个操作都带模型/模式/部署快照，
 * 保证事后能还原「当时用的是哪套」。
 */
export interface NativeAvOperationSnapshot {
  /** 部署绑定 id，例如 `h3.local.comfy.fl2va`。 */
  deploymentId: string;
  /** 本次操作的生成模式。 */
  mode: NativeAvMode;
  /** 调用时点的模型名。 */
  modelName: string;
  /** 是否期望原生音频输出；H3/Seedance 恒为 `true`。 */
  hasNativeAudio: true;
  /** provider id，例如 `comfyui`、`hailuo-minimax`、`seedance-volcengine`。 */
  providerId: string;
}

// ── 输出类型 ───────────────────────────────────────────────────────────────────

/** 工作流当前状态下允许用户触发的动作。 */
export type WorkflowAction =
  | "start"
  | "pause"
  | "resume"
  | "cancel"
  | "retry_failed"
  | "view_graph"
  | "view_history";

/**
 * 工作流定义 + 当前（或最近一次）运行的合并视图。
 *
 * 性能：图边与节点定义最多各加载一次；节点运行状态是分页摘要，绝不加载全部历史尝试。
 */
export interface WorkflowView {
  /** 工作流定义 id。 */
  workflowId: string;
  /** 隔离边界；与请求里的 `projectId` 一致。 */
  projectId: string;
  /** 工作流定义修订号。 */
  revision: number;
  label: string;

  /** 图拓扑；`includeGraph` 为 false 或没有可用快照时为 `null`。 */
  graph: {
    nodeIds: string[];
    edges: OperationEdge[];
    validation: GraphValidationResult;
  } | null;

  /** 当前或最近一次运行状态；`includeRunState` 为 false 或无运行时为 `null`。 */
  currentRun: {
    runId: string;
    status: RunStatus;
    /** 由节点状态聚合出的工作流级结论，与 `status` 不是同一维度。 */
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
    /** 运行创建时间戳，毫秒。 */
    createdAtMs: number;
    /** 运行最后更新时间戳，毫秒。 */
    updatedAtMs: number;
  } | null;

  /** 按当前状态算出的可执行动作；不校验用户权限，权限由调用方叠加。 */
  availableActions: WorkflowAction[];
}

/**
 * 单个操作（节点）的明细视图，含当前尝试状态、最近尝试与结果。
 */
export interface OperationView {
  operationId: string;
  /** 图里的节点 id；与 `operationId` 同值。 */
  nodeId: string;
  workflowId: string;
  projectId: string;

  /** 该节点在当前运行里的状态。 */
  state: NodeRunState;
  /** 已产生的尝试数，取自最新尝试记录的 `attempt`。 */
  attemptCount: number;

  /** 最新一次尝试的完整明细；没有任何尝试时为 `null`。 */
  latestAttempt: OperationAttemptView | null;

  /** 命中的尝试记录条数，用于摘要展示。 */
  recentAttemptCount: number;

  /** 编译状态：以最新尝试有没有快照引用判定。 */
  compilation: {
    status: "compiled" | "pending" | "stale" | "failed";
    promptRevisionId: string | null;
    errorMessage: string | null;
  };

  /** 最新失败尝试上的错误；没有失败事件时两个字段都是 `null`。 */
  lastError: {
    code: string | null;
    message: string | null;
  };
}

/**
 * 单次操作尝试的完整明细。
 */
export interface OperationAttemptView {
  attemptId: string;
  /** 第几次尝试，从 1 开始。 */
  attempt: number;
  /** 生产操作的原始状态字符串，未映射成 `NodeRunState`。 */
  state: string;
  operationKey: string;
  /** 冻结输入；当前读模型恒返回空对象，字段尚未落到这张表。 */
  frozenInput: Record<string, unknown>;
  outputRefs: string[];
  errorCode: string | null;
  errorMessage: string | null;
  /** 关联的后台任务 id；未建任务时为 `null`。 */
  taskId: string | null;
  /** 远端 provider 的句柄；未提交或未拿到时为 `null`。 */
  remoteHandle: string | null;
  /** 记录最后更新时间戳，毫秒。 */
  updatedAtMs: number;
}

/**
 * 分页列表里非最新尝试的摘要视图（省掉 frozenInput、outputRefs 等大字段）。
 */
export interface OperationAttemptSummary {
  attemptId: string;
  attempt: number;
  state: string;
  errorCode: string | null;
  updatedAtMs: number;
}

/** 一页尝试记录。 */
export interface PaginatedAttempts {
  /** 本页条目；只有页内 try 号最大的那条是完整明细，其余是摘要。 */
  items: (OperationAttemptView | OperationAttemptSummary)[];
  /** 下一页游标；没有更多时为 `null`。 */
  nextCursor: string | null;
  /** 命中过滤条件的总条数（单独 COUNT，不受分页影响）。 */
  totalCount: number;
}

// ── 动作可用性判定 ────────────────────────────────────────────────────────────────

/**
 * 根据运行状态判断工作流当前能执行哪些动作。
 * 纯状态判定，不查用户权限；`workflowStatus` 为 `partial_failed` 时额外给出重试入口。
 * `runStatus` 为 `null` 表示还没有运行，此时只能开始或看图。
 */
export function getAvailableWorkflowActions(
  runStatus: RunStatus | null,
  workflowStatus: string | null,
): WorkflowAction[] {
  const actionSet = new Set<WorkflowAction>();

  // 图任何时候都能看
  actionSet.add("view_graph");

  if (!runStatus) {
    // 还没有运行：只能开始，直接返回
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
      // 已完成的运行不再提供控制类动作
      break;
    case "cancelled":
      // 已取消同理
      break;
    case "blocked":
      actionSet.add("cancel");
      break;
  }

  // 有部分失败时给出重试入口（重试谁由调用方逻辑决定）
  if (workflowStatus === "partial_failed") {
    actionSet.add("retry_failed");
  }

  return [...actionSet];
}

// ── 读取辅助 ───────────────────────────────────────────────────────────────────

/**
 * 取事件载荷里的边数组；载荷不是对象或 `edges` 不是数组时返回空数组，
 * 即「图快照缺边」而不是抛错。
 */
function parseEdgesFromPayload(payload: Record<string, unknown>): OperationEdge[] {
  const rawEdges = payload.edges;
  if (!Array.isArray(rawEdges)) return [];
  return rawEdges as OperationEdge[];
}

/**
 * 从工作流最近一次运行的 `run_started` 事件里读出图快照。
 * 先按 `projectId` + `planId` 找最近一行运行（隔离边界），再取该运行的 `run_started` 事件；
 * 没有运行、没有事件、或快照里节点为空时返回 `null`，由调用方决定降级展示。
 */
function readLatestGraphSnapshot(
  db: MarkArtLandDb,
  workflowId: string,
  projectId: string,
): { nodeIds: string[]; edges: OperationEdge[] } | null {
  // 找属于该工作流的运行：projectId 保证不跨项目，planId 存的是工作流修订 id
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

// ── 视图函数（只读） ───────────────────────────────────────────────────────────────

/**
 * 取统一工作流视图：定义 + 图 + 当前运行状态（节点状态为分页摘要）。
 *
 * 画布与传统工作流页面共用这个读模型（D-010），全程不写库。
 * 图的来源分两种：有运行时用最近一次 `run_started` 事件里的快照；只有定义没有运行时，改用
 * `operationNodeRevisions` 的最新修订（已归档节点剔除）与 `operationEdges` 现算，并跑
 * O(V+E) 的 `validateOperationGraph`。
 * 失败语义：定义与运行都不存在时返回 `reference_unavailable`；历史运行缺冻结节点定义时
 * `graph.validation` 给出 `definition_snapshot_unavailable`（图仍返回，只是校验不可用）。
 * 隔离：所有查询都带 `projectId`。
 */
export function getWorkflowView(db: MarkArtLandDb, input: unknown): ProductionResult<WorkflowView> {
  const parsed = GetWorkflowViewInputSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "invalid getWorkflowView input", {
      details: { issues: parsed.error.issues.slice(0, 10).map((i) => i.message) },
    });
  }
  const cmd = parsed.data;

  // 最近一次运行：按创建时间倒序取一行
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

  // 从最近运行的 run_started 事件读图
  let graph: WorkflowView["graph"] = null;
  if (cmd.includeGraph && latestRun) {
    const snapshot = readLatestGraphSnapshot(db, cmd.workflowId, cmd.projectId);
    if (snapshot) {
      // 校验图（O(V+E)，性能目标 D-013）
      const nodeMap = new Map<string, OperationNode>();
      // 事件快照里只存了节点 id，没有完整节点定义，所以校验只能给出「不可用」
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
    // 没有运行时按定义现算图：每个 operationId 取修订号最大的一行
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
    // 已归档节点不进图；解析用 schema 兜底，坏数据在这里就会暴露成异常而不是脏图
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

  // 组装当前运行状态
  let currentRun: WorkflowView["currentRun"] = null;
  if (cmd.includeRunState && latestRun) {
    const snapshot = readLatestGraphSnapshot(db, cmd.workflowId, cmd.projectId);
    if (snapshot) {
      const { nodeIds, edges } = snapshot;

      // 载入该运行下的全部操作记录
      const ops = db
        .select()
        .from(productionOperations)
        .where(eq(productionOperations.runId, latestRun.id))
        .all();

      // 每个节点只取 attempt 最大的一条作为当前状态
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

      // 节点状态由运行事实现算，不读另一份状态表
      const computedStates = evaluateDagReadiness(nodeIds, edges, operationStates);
      const leafIds = findLeafNodes(nodeIds, edges);
      const workflowStatus = computeWorkflowStatus(computedStates, leafIds);

      // 按状态计数；`exhausted`/`cancelled` 归入 failed，`ready` 归入 waiting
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

  // 动作由状态推导；这里的 workflowStatus 是聚合结论而不是运行记录里的 status
  const availableActions = getAvailableWorkflowActions(
    currentRun?.status ?? null,
    currentRun?.workflowStatus ?? null,
  );

  return productionOk({
    workflowId: cmd.workflowId,
    projectId: cmd.projectId,
    // 没有定义时退回运行记录的 planRevision；两者都没有才用 0
    revision: definition?.revision ?? latestRun?.planRevision ?? 0,
    label: definition?.label ?? "",
    graph,
    currentRun,
    availableActions,
  });
}

/**
 * 取单个操作（节点）在其工作流运行里的明细视图。
 *
 * 返回节点当前状态、最新一次尝试的明细、编译状态与执行错误；不加载全部历史尝试，需要历史时
 * 用 {@link listOperationAttempts}。
 * 定位方式：`operationId` 就是图里的 nodeId，用 {@link nodeKeyFilter} 在操作键里匹配。
 * 失败语义：项目内没有任何匹配尝试返回 `reference_unavailable`；尝试在但所属运行查不到
 * （例如运行被清理）也返回同一个 code。
 * 隔离：操作与运行查询都带 `projectId`。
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

  // operationId 就是图里的 nodeId；用 LIKE 匹配含该节点段的操作键
  const ops = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.projectId, cmd.projectId),
        // 用 LIKE 匹配操作键里含该 nodeId 的段
        nodeKeyFilter(cmd.operationId),
      ),
    )
    // 查询按更新时间、尝试号、id 依次倒序，保证同一节点多条记录的顺序稳定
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

  // 最新一条就是当前尝试
  const latestOp = ops[0];
  if (!latestOp) return productionError("reference_unavailable", "operation not found");
  const latestRun = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, latestOp.runId), eq(productionRuns.projectId, cmd.projectId)))
    .get();
  if (!latestRun) return productionError("reference_unavailable", "workflow run not found");

  // 把操作状态映射成 DAG 节点状态
  const nodeRunState = mapOperationStateToNodeRunState(latestOp.state);

  // 组装最新尝试视图；`frozenInput` 恒为空对象（输入快照存在编译载荷里，不在这张表）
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

  // 只取最近一次 operation_failed 事件里的错误；事件缺失就保持 null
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
    // 只有「有」和「没有」两态：有快照引用记 compiled，否则 pending（不在这里判失效）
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
 * 把生产操作的状态字符串映射成 DAG 节点状态。
 * 只有 `running`/`succeeded`/`failed`/`exhausted` 有直接对应；`registered`/`queued` 视为
 * `ready`（已注册但还没开始跑）；其余未知状态一律按 `waiting_dependencies` 处理，
 * 宁可显示「等在依赖上」也不误报成可执行。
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
 * 按操作记录 id 取单次尝试的完整明细。
 *
 * 除了行本身，还会带出该尝试上最近的 `operation_failed` / `operation_succeeded` 事件
 * （最多查 5 条），用失败事件回填 `errorCode`/`errorMessage`。
 * 失败语义：记录不存在、或操作键不是工作流节点格式时都返回 `reference_unavailable`，
 * 两种情况不区分——跨项目查询同样落在这条路径上，等同不存在。
 * 隔离：主查询与事件查询都带 `projectId`。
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

  // 操作键必须能解析成工作流节点格式，否则不是这里要展示的东西
  if (!op || !parseWorkflowNodeOperationKey(op.operationKey)) {
    return productionError("reference_unavailable", "operation attempt not found", {
      details: { attemptId: cmd.attemptId },
    });
  }

  // 带出该尝试的终态事件，最多 5 条；错误详情优先取 operation_failed 那条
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
 * 游标分页列出某节点的尝试记录。
 *
 * 只有本页里 attempt 号最大的那条返回完整明细，其余返回摘要。游标格式是
 * `<updatedAtMs>_<recordId>`：先比更新时间，同一毫秒内用记录 id 兜底，保证翻页不重不漏。
 * 性能（D-013）：每页最多 `limit` 条（缺省 20、上限 100）；多取 1 条判断是否还有下一页；
 * 绝不把全部历史尝试读进内存。`totalCount` 是单跑的 COUNT，不受分页影响。
 * 失败语义：输入不合法或游标格式不对返回 `invalid_input`。
 * 隔离：列表查询与计数查询都带 `projectId`。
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
  // 隔离边界 + 节点过滤；后续所有分页条件都追加在这个数组上
  const filters = [
    eq(productionOperations.projectId, cmd.projectId),
    nodeKeyFilter(cmd.operationId),
  ];
  if (cmd.cursor) {
    // 游标左半是更新时间戳（毫秒），右半是记录 id；解析失败即判输入非法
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
    .limit(limit + 1) // 多取一条用来判断还有没有下一页
    .all();

  const hasMore = ops.length > limit;
  const items = ops.slice(0, limit);

  // 页内尝试号最大的一条：只有它返回完整明细
  const latestAttemptNum = items.reduce((max, op) => Math.max(max, op.attempt), 0);

  // 组装条目：最新一条给完整视图，其余给摘要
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

  // 用本页最后一条拼下一页游标；没有下一页就返回 null
  let nextCursor: string | null = null;
  const lastItem = items[items.length - 1];
  if (hasMore && lastItem) {
    nextCursor = `${lastItem.updatedAt}_${lastItem.id}`;
  }

  // 总数单独 COUNT，避免为计数把记录全读出来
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
 * 缓存失效辅助：返回应触发工作流视图缓存失效的 `ProjectChange` 事件列表。
 *
 * 纯投影函数，不发事件、不写状态；调用方拿到后自行派发。项目的任务域有任何变化都会命中
 * 工作流视图，因此这里只按工作流 id 给出粒度。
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
