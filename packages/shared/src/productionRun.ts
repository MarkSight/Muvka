/**
 * 定义 production run、操作尝试、人工决策和预算账本的共享数据契约。
 *
 * RUN — E（命令与协调）、I（HTTP）和 C（Agent）共用这些契约；
 * 见 `docs/backlogs/2026-09-06-unified-creation/contracts.md` §RUN。
 * 本模块只保存可序列化数据与纯 helper；持久化、CAS 事务和 TaskCenter 入队由 E 的命令层负责。
 */
import { z } from "zod";
import {
  NonNegativeIntSchema,
  PlanIdSchema,
  PlanPatchSchema,
  PlanScenarioSchema,
  PositiveIntSchema,
  type ProductionResult,
  productionError,
  productionOk,
} from "./creativePlan.js";
import { canonicalSnapshotJson, defaultStableHash } from "./productionMedia.js";

// ── 运行身份与读取模型 ──────────────────────────────────────────────────────

/** 生产运行从规划到完成、阻断或取消的状态。 */
export const RunStatusSchema = z.enum([
  "planning",
  "running",
  "paused",
  "completed",
  "cancelled",
  "blocked",
]);
/** 生产运行的生命周期状态。 */
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** 运行开始时选择的执行交互方式。 */
export const ExecutionModeSchema = z.enum(["auto", "preview", "interactive"]);
/** 自动、预览或交互执行方式。 */
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

/** 固定运行引用的计划修订，防止运行隐式跟随后续计划变更。 */
export const RunRefSchema = z
  .object({ planId: PlanIdSchema, revision: NonNegativeIntSchema })
  .strict();
/** 指向特定计划修订，避免运行隐式跟随计划后续修改。 */
export type RunRef = z.infer<typeof RunRefSchema>;

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 生产首页（I）与 Agent（C）共享的运行读取模型。
 */
export const RunViewSchema = z
  .object({
    runId: PlanIdSchema,
    projectId: PlanIdSchema,
    scenario: PlanScenarioSchema,
    status: RunStatusSchema,
    /** 运行记录自身的乐观修订号；命令用它执行 CAS。 */
    revision: NonNegativeIntSchema,
    planRef: RunRefSchema,
    executionMode: ExecutionModeSchema,
    /** 本次运行必须交付的交付物 id，启动运行时冻结。 */
    expectedDeliverables: z.array(PlanIdSchema).max(500),
    /** 已完成的交付物 id，取自 `expectedDeliverables`。 */
    completedDeliverables: z.array(PlanIdSchema).max(500).default([]),
    /** 读取模型按 `expectedDeliverables` 减去已完成项算出，调用方不必自行推导。 */
    missingDeliverables: z.array(PlanIdSchema).max(500).default([]),
    /** 仍在等待用户回答的决策 id。 */
    pendingDecisions: z.array(PlanIdSchema).max(200).default([]),
    budgetView: z.lazy(() => BudgetViewSchema),
    /** null 表示当前没有被阻断。 */
    blockedReason: z.string().max(2000).nullable().default(null),
    /** 客户端已确认的事件游标；readRun 返回当前游标。 */
    eventsCursor: NonNegativeIntSchema.default(0),
    /** 创建时间戳，单位 ms。 */
    createdAtMs: NonNegativeIntSchema,
    /** 最近更新时间戳，单位 ms。 */
    updatedAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 同时呈现交付物、待决策项和预算聚合值的运行视图。 */
export type RunView = z.infer<typeof RunViewSchema>;

// ── 操作身份：逻辑去重键与独立尝试 ──────────────────────────────────────────

/** 生产流程中可被独立去重和重试的操作类别。 */
export const OperationTypeSchema = z.enum([
  "prepare_materials",
  "generate_media",
  "assess_quality",
  "repair_media",
  "compose_timeline",
  "deliver_artifact",
]);
/** 操作类别。 */
export type OperationType = z.infer<typeof OperationTypeSchema>;

/** 逻辑操作身份由运行、计划修订、目标、操作类型和输入哈希共同组成。 */
export const OperationKeySpec = z
  .object({
    runId: PlanIdSchema,
    planRevision: NonNegativeIntSchema,
    targetId: PlanIdSchema,
    operationType: OperationTypeSchema,
    inputHash: z.string().min(1).max(256),
  })
  .strict();
/** 用于登记和匹配重复操作的完整身份。 */
export type OperationKey = z.infer<typeof OperationKeySpec>;

/** 将逻辑操作身份编码为存储用键；各字段顺序属于持久化契约。 */
export function operationKeyString(spec: OperationKey): string {
  return [spec.runId, spec.planRevision, spec.operationType, spec.targetId, spec.inputHash].join(
    "::",
  );
}

/** 对 JSON 安全输入生成稳定哈希；密钥类字段和签名 URL 查询串不参与身份。 */
export function operationInputHash(
  input: unknown,
  hash: (value: string) => string = defaultStableHash,
): string {
  return hash(canonicalSnapshotJson(input));
}

/** 单次操作尝试的登记、排队、运行和终态。 */
export const OperationAttemptStateSchema = z.enum([
  "registered",
  "queued",
  "running",
  "succeeded",
  "failed",
  "exhausted",
]);
/** 操作尝试状态。 */
export type OperationAttemptState = z.infer<typeof OperationAttemptStateSchema>;

/**
 * 同一 operationKey 下可有多次尝试；taskId 和 jobId 属于尝试，不属于逻辑操作。
 */
export const OperationRecordSchema = z
  .object({
    operationKey: z.string().min(1),
    attempt: PositiveIntSchema,
    state: OperationAttemptStateSchema,
    inputHash: z.string().min(1).max(256),
    /** 承载本次尝试的 task id；null 表示尚未入队。 */
    taskId: PlanIdSchema.nullable().default(null),
    /** provider 回执句柄；已有回执且未成功时不得重新提交，只能按回执恢复。 */
    remoteHandle: z.string().min(1).max(200).nullable().default(null),
    /** 此次尝试产出的交付物或候选项 id。 */
    outputRefs: z.array(PlanIdSchema).max(200).default([]),
    updatedAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 带尝试次数、输入哈希和结果引用的操作记录。 */
export type OperationRecord = z.infer<typeof OperationRecordSchema>;

/** 判断重复操作时复用已成功结果、开启新尝试或返回冲突。 */
export type OperationIdempotency =
  | { action: "reuse"; record: OperationRecord }
  | { action: "new_attempt"; reason: "no_record" | "previous_failed" | "user_regenerate" }
  | { action: "conflict"; reason: "input_mismatch" | "in_flight" };

/**
 * 为一次协调或登记输入决定幂等行为。
 * 相同键和输入且已成功时复用输出；输入不同或尝试仍在运行时冲突；用户明确要求重生成则开启新尝试。
 *
 * `userRequestedRegeneration` 的判断在最前面，所以它同时越过 `in_flight` 冲突：同一键正在跑时也会开新尝试。
 */
export function resolveOperationIdempotency(input: {
  incoming: OperationKey;
  existing?: OperationRecord | null;
  userRequestedRegeneration?: boolean;
}): OperationIdempotency {
  if (input.userRequestedRegeneration) {
    return { action: "new_attempt", reason: "user_regenerate" };
  }
  const existing = input.existing;
  if (!existing) return { action: "new_attempt", reason: "no_record" };
  if (existing.inputHash !== input.incoming.inputHash) {
    return { action: "conflict", reason: "input_mismatch" };
  }
  if (existing.state === "succeeded") return { action: "reuse", record: existing };
  if (
    existing.state === "registered" ||
    existing.state === "queued" ||
    existing.state === "running"
  ) {
    return { action: "conflict", reason: "in_flight" };
  }
  return { action: "new_attempt", reason: "previous_failed" };
}

// ── 运行事件：只追加事实并固定载荷版本 ──────────────────────────────────────

/** 运行、决策、操作与账本变更的事件类别。 */
export const RunEventTypeSchema = z.enum([
  "run_started",
  "run_paused",
  "run_resumed",
  "run_cancelled",
  "run_blocked",
  "run_completed",
  "decision_requested",
  "decision_resolved",
  "operation_registered",
  "operation_enqueued",
  "operation_succeeded",
  "operation_failed",
  "revision_committed",
  "budget_recorded",
  "deliverable_completed",
  // 原生音视频工作流事件；来源见 `docs/designs/2026-09-11-原生音画节点制作重塑.md`。
  /**
   * 原生音视频生成操作已提交给 provider。
   * payload 包含模型、模式和参考素材信息。
   */
  "native_generation_started",
  /**
   * 原生音视频模型已生成媒体候选项。
   * payload 引用候选项 id，并包含 hasNativeAudio=true。
   */
  "native_candidate_generated",
  /**
   * 对原生候选项联合执行音视频质量检查，替代旧的分开检查模式。
   */
  "native_quality_assessed",
  /**
   * 计划修订在操作图中新增或修改原生音视频操作时记录。
   * 操作图首次保存，以及每次增删原生生成节点时都会追加此事件。
   */
  "native_graph_committed",
]);
/** 追加到运行事件流的稳定事件类别。 */
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

/** 运行事件采用每运行唯一序号，并只携带可安全回放的事实。 */
export const RunEventSchema = z
  .object({
    runId: PlanIdSchema,
    /** 每个运行从 1 开始的事件序号；runId 与 seq 组合唯一。 */
    seq: PositiveIntSchema,
    type: RunEventTypeSchema,
    /** 关联的操作键；null 表示该事件不绑定具体操作（例如运行级状态变更）。 */
    operationKey: z.string().min(1).nullable().default(null),
    /** 载荷结构的版本号；回放方按它解释 `payload`，未标注时按 1。 */
    payloadSchemaVersion: PositiveIntSchema.default(1),
    /** JSON 安全的事件正文，只放事实，不放密钥或完整模型输出。 */
    payload: z.record(z.unknown()).default({}),
    actor: z.string().min(1).max(200).nullable().default(null),
    /** Outbox 去重键，标识产生此事件的命令意图；null 表示没有关联请求。 */
    requestId: z.string().min(1).max(200).nullable().default(null),
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 可追加并按游标读取的运行事件。 */
export type RunEvent = z.infer<typeof RunEventSchema>;

// ── 创作决策：与工具批准和预算凭证分开 ──────────────────────────────────────

/** 运行需要用户回答的创作决策类别。 */
export const DecisionKindSchema = z.enum([
  "direction",
  "fact_revision",
  "preview_approval",
  "style",
  "voice",
  "scope_change",
]);
/** 创作决策类别。 */
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

/** 用户对一项创作决策的追加回答。 */
export const DecisionAnswerSchema = z
  .object({
    /** approved、revised 或 cancelled；新回答追加，旧回答保留。 */
    resolution: z.enum(["approved", "revised", "cancelled"]),
    payload: z.record(z.unknown()).default({}),
    /** 由服务端认证的用户；模型不能自行指定此值。 */
    answeredBy: z.string().min(1).max(200),
    answeredAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 已认证且带回答时间的用户决策记录。 */
export type DecisionAnswer = z.infer<typeof DecisionAnswerSchema>;

/** 将问题绑定到提出时的运行快照，并追加后续回答。 */
export const RunDecisionSchema = z
  .object({
    decisionId: PlanIdSchema,
    runId: PlanIdSchema,
    kind: DecisionKindSchema,
    question: z.string().min(1).max(4000),
    /** 提出问题时的运行和计划快照哈希；提交回答时用于拒绝过期操作。 */
    snapshotHash: z.string().min(1).max(256),
    status: z.enum(["pending", "resolved"]).default("pending"),
    answers: z.array(DecisionAnswerSchema).max(20).default([]),
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 保留原始问题、快照和回答历史的创作决策。 */
export type RunDecision = z.infer<typeof RunDecisionSchema>;

/** 禁止混入创作决策的工具批准字段名，防止两种授权语义混淆。 */
const TOOL_APPROVAL_KEY_PATTERN = /^(toolCallId|toolName|toolApproval|approvedTools)$/i;

/**
 * 对决策应用一条回答，只返回新值，不负责持久化或追加事件。
 * 快照不匹配、决策已解决或 payload 含工具批准字段时返回错误；既有回答不会被覆盖。
 */
export function applyDecisionAnswer(input: {
  decision: RunDecision;
  answer: DecisionAnswer;
  displayedSnapshotHash: string;
}): ProductionResult<{ decision: RunDecision }> {
  const { decision, answer, displayedSnapshotHash } = input;
  for (const key of Object.keys(answer.payload)) {
    if (TOOL_APPROVAL_KEY_PATTERN.test(key)) {
      return productionError(
        "invalid_input",
        "tool approval fields cannot be part of a creative decision",
        { details: { field: key } },
      );
    }
  }
  if (decision.status === "resolved") {
    return productionError("stale_revision", "decision already resolved", {
      details: { decisionId: decision.decisionId },
    });
  }
  if (displayedSnapshotHash !== decision.snapshotHash) {
    return productionError("stale_revision", "decision snapshot is out of date", {
      details: { decisionId: decision.decisionId, displayed: displayedSnapshotHash },
    });
  }
  return productionOk({
    decision: {
      ...decision,
      status: "resolved" as const,
      answers: [...decision.answers, answer],
    },
  });
}

// ── 预算凭证：金额只追加，纠正项引用原凭证 ──────────────────────────────────

/** 预算账本记录的授权、预留、实扣、释放或纠正类别。 */
export const BudgetEventTypeSchema = z.enum([
  "authorization",
  "reservation",
  "actual",
  "release",
  "correction",
]);
/** 预算凭证类别。 */
export type BudgetEventType = z.infer<typeof BudgetEventTypeSchema>;

/** 货币最小单位的非负整数，或明确字符串 `unknown`；未知金额不能当作 0。 */
export const BudgetAmountSchema = z.union([z.number().int().nonnegative(), z.literal("unknown")]);
/** 货币最小单位的非负整数，或明确的 unknown。 */
export type BudgetAmount = z.infer<typeof BudgetAmountSchema>;

/** 追加式预算凭证；纠正金额必须引用原凭证，而不是修改旧记录。 */
export const BudgetEventSchema = z
  .object({
    /** 凭证去重键；重放时同键只折叠一次，冲突正文由命令层拒绝。 */
    eventKey: z.string().min(1).max(256),
    runId: PlanIdSchema,
    /** 关联的操作键；null 表示凭证未绑定操作，聚合时归入未绑定预留。 */
    operationKey: z.string().min(1).nullable().default(null),
    attempt: PositiveIntSchema.nullable().default(null),
    type: BudgetEventTypeSchema,
    currency: z.string().min(3).max(8),
    /** 以货币最小单位记账，或显式记录为 unknown。 */
    amount: BudgetAmountSchema,
    quoteVersion: z.string().min(1).max(100).nullable().default(null),
    sourceId: z.string().min(1).max(200).nullable().default(null),
    /** 纠正项指向被调整的凭证；历史金额不会被原地修改。 */
    reversalOf: z.string().min(1).max(256).nullable().default(null),
    /** 凭证创建时间戳，单位 ms。 */
    createdAtMs: NonNegativeIntSchema,
  })
  .strict();
/** 可重放的预算授权、消费、预留、释放和纠正事件。 */
export type BudgetEvent = z.infer<typeof BudgetEventSchema>;

/** 将凭证汇总成当前预留、实扣、释放及未知金额状态。 */
export const BudgetViewSchema = z
  .object({
    /** 无凭证时为 null；出现凭证后使用账本货币。 */
    currency: z.string().min(3).max(8).nullable(),
    /** 尚未结算或释放的预留金额，单位为货币最小单位。 */
    reservedMinor: z.number().int().nonnegative(),
    /** 已确认实扣总额，单位为货币最小单位。 */
    actualMinor: z.number().int().nonnegative(),
    /** 已释放的预留总额，单位为货币最小单位。 */
    releasedMinor: z.number().int().nonnegative(),
    /** 存在未结预留或实扣的未知金额时为 true。 */
    hasUnknownAmount: z.boolean(),
    /** 已批准授权总额，单位为货币最小单位；null 表示没有授权凭证。 */
    authorizationMinor: z.number().int().nonnegative().nullable(),
  })
  .strict();
/** 账本凭证的纯聚合视图；未知金额与零金额保持区分。 */
export type BudgetView = z.infer<typeof BudgetViewSchema>;

/**
 * 将预算凭证折叠为视图。纠正项引用原事件并计入原类别；实扣只抵扣同一操作和尝试的预留。
 * 金额不原地修改，视图始终由凭证重新计算。
 */
export function applyBudgetEvents(events: readonly BudgetEvent[]): BudgetView {
  const view: BudgetView = {
    currency: null,
    reservedMinor: 0,
    actualMinor: 0,
    releasedMinor: 0,
    hasUnknownAmount: false,
    authorizationMinor: null,
  };
  // 账本读取顺序不保证与追加顺序一致。保留每个键的首次记录，并在原凭证之后处理纠正项。
  // 否则先到的纠正项会被忽略，后续重放得出不同余额。
  const byKey = new Map<string, BudgetEvent>();
  for (const event of events) if (!byKey.has(event.eventKey)) byKey.set(event.eventKey, event);
  const orderedEvents: BudgetEvent[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (event: BudgetEvent) => {
    if (visited.has(event.eventKey)) return;
    // 遗留数据可能包含纠正循环；写入校验通常会拒绝它，这里仍避免递归无限循环。
    if (visiting.has(event.eventKey)) return;
    visiting.add(event.eventKey);
    if (event.reversalOf) {
      const original = byKey.get(event.reversalOf);
      if (original) visit(original);
    }
    visiting.delete(event.eventKey);
    visited.add(event.eventKey);
    orderedEvents.push(event);
  };
  for (const event of events) visit(event);
  const seenEventKeys = new Set<string>();
  // 同一操作可有多次尝试。预留和实扣必须匹配操作及尝试，避免旧尝试的迟到回调消费新尝试的预留。
  const reservationKey = (event: {
    operationKey: string | null;
    attempt: number | null;
  }): string | null =>
    event.operationKey === null ? null : `${event.operationKey}::${event.attempt ?? "none"}`;
  const openReservations = new Map<string, number>();
  const UNBOUND_RESERVATION_KEY = "__unbound__";
  // 未知预留按凭证 id 跟踪；同一键下的多次尝试不能被一次释放同时清除。
  const unknownReservations = new Map<string, string[]>();
  const unknownReservationKeys = new Map<string, string>();
  const cancelledUnknownReservations = new Set<string>();
  const unknownActuals = new Set<string>();
  const actualConsumption = new Map<string, number>();
  const unknownActualConsumption = new Map<string, string | null>();
  const releaseConsumption = new Map<string, Map<string, number>>();
  const unknownReleaseConsumption = new Map<string, string[]>();

  // 返回实际调整的金额；余额下限为零，反向凭证只能恢复真实被消费的部分。
  const adjustOpenReservation = (key: string | null, delta: number): number => {
    if (!key) return 0;
    const current = openReservations.get(key) ?? 0;
    const next = Math.max(0, current + delta);
    openReservations.set(key, next);
    return delta < 0 ? current - next : next - current;
  };
  const consumeReservation = (key: string | null, amount: number): number =>
    adjustOpenReservation(key, -Math.max(0, amount));
  const addUnknownReservation = (key: string, voucher: string) => {
    const bucket = unknownReservations.get(key) ?? [];
    bucket.push(voucher);
    unknownReservations.set(key, bucket);
    unknownReservationKeys.set(voucher, key);
  };
  // 未绑定的旧凭证按当前 map 顺序取一张，绑定凭证只在自己的键下匹配。
  const takeUnknownReservation = (key: string | null): string | null => {
    const candidates = key ? [key] : [...unknownReservations.keys()];
    for (const candidate of candidates) {
      const bucket = unknownReservations.get(candidate);
      const voucher = bucket?.shift();
      if (!voucher) continue;
      if (bucket?.length) unknownReservations.set(candidate, bucket);
      else unknownReservations.delete(candidate);
      return voucher;
    }
    return null;
  };
  // 释放或实扣被纠正时恢复原未知预留；已取消的预留不得复活。
  const restoreUnknownReservation = (voucher: string) => {
    if (cancelledUnknownReservations.has(voucher)) return;
    const key = unknownReservationKeys.get(voucher);
    if (!key) return;
    const bucket = unknownReservations.get(key) ?? [];
    if (!bucket.includes(voucher)) bucket.push(voucher);
    unknownReservations.set(key, bucket);
  };
  const removeUnknownReservation = (voucher: string) => {
    const key = unknownReservationKeys.get(voucher);
    if (!key) return;
    const bucket = unknownReservations.get(key);
    if (!bucket) return;
    const remaining = bucket.filter((candidate) => candidate !== voucher);
    if (remaining.length) unknownReservations.set(key, remaining);
    else unknownReservations.delete(key);
  };
  const refreshUnknown = () => {
    view.hasUnknownAmount = unknownReservations.size > 0 || unknownActuals.size > 0;
  };

  for (const event of orderedEvents) {
    // 旧存储没有唯一索引，重放结果可能重复凭证；聚合时只折叠一次，冲突正文仍由命令层拒绝。
    if (seenEventKeys.has(event.eventKey)) continue;
    seenEventKeys.add(event.eventKey);
    const key = reservationKey(event);
    const ledgerKey = key ?? UNBOUND_RESERVATION_KEY;
    const isReversal = event.reversalOf !== null;
    const original = isReversal ? byKey.get(event.reversalOf as string) : undefined;
    const bucket = isReversal ? (original?.type ?? "correction") : event.type;
    if (view.currency === null) view.currency = event.currency;
    if (event.amount === "unknown") {
      if (bucket === "reservation") {
        if (isReversal) {
          const originalKey = event.reversalOf as string;
          cancelledUnknownReservations.add(originalKey);
          removeUnknownReservation(originalKey);
        } else {
          addUnknownReservation(ledgerKey, event.eventKey);
        }
      } else if (bucket === "actual") {
        if (isReversal) {
          const originalKey = event.reversalOf as string;
          unknownActuals.delete(originalKey);
          const consumedReservation = unknownActualConsumption.get(originalKey);
          if (consumedReservation) restoreUnknownReservation(consumedReservation);
          unknownActualConsumption.delete(originalKey);
        } else {
          const consumedReservation = takeUnknownReservation(key);
          unknownActuals.add(event.eventKey);
          unknownActualConsumption.set(event.eventKey, consumedReservation);
        }
      } else if (bucket === "release") {
        if (isReversal) {
          const consumed = unknownReleaseConsumption.get(event.reversalOf as string) ?? [];
          for (const voucher of consumed) restoreUnknownReservation(voucher);
        } else {
          const consumed = takeUnknownReservation(key);
          unknownReleaseConsumption.set(event.eventKey, consumed ? [consumed] : []);
        }
      }
      refreshUnknown();
      continue;
    }
    if (view.currency === null) view.currency = event.currency;
    const sign = isReversal ? -1 : 1;
    switch (bucket) {
      case "authorization":
        view.authorizationMinor = Math.max(0, (view.authorizationMinor ?? 0) + sign * event.amount);
        break;
      case "reservation":
        view.reservedMinor = Math.max(0, view.reservedMinor + sign * event.amount);
        adjustOpenReservation(ledgerKey, sign * event.amount);
        break;
      case "actual": {
        view.actualMinor = Math.max(0, view.actualMinor + sign * event.amount);
        if (isReversal) {
          const consumed = actualConsumption.get(event.reversalOf as string) ?? 0;
          const originalEvent = byKey.get(event.reversalOf as string);
          const originalKey = originalEvent ? reservationKey(originalEvent) : key;
          adjustOpenReservation(originalKey, consumed);
          view.reservedMinor = Math.max(0, view.reservedMinor + consumed);
        } else {
          const consumed = consumeReservation(ledgerKey, event.amount);
          actualConsumption.set(event.eventKey, consumed);
          view.reservedMinor = Math.max(0, view.reservedMinor - consumed);
        }
        break;
      }
      case "release":
        view.releasedMinor = Math.max(0, view.releasedMinor + sign * event.amount);
        if (isReversal) {
          const released = releaseConsumption.get(event.reversalOf as string) ?? new Map();
          let restored = 0;
          for (const [releasedKey, amount] of released) {
            restored += adjustOpenReservation(releasedKey, amount);
          }
          view.reservedMinor = Math.max(0, view.reservedMinor + restored);
        } else {
          const released = new Map<string, number>();
          if (key) {
            const adjusted = adjustOpenReservation(key, -event.amount);
            if (adjusted > 0) released.set(key, adjusted);
          } else {
            // 兼容未绑定操作的旧释放凭证，按稳定顺序消耗未结预留；新凭证始终按操作和尝试绑定。
            let remaining = event.amount;
            for (const [candidateKey, open] of openReservations) {
              if (remaining <= 0) break;
              const adjusted = adjustOpenReservation(candidateKey, -remaining);
              if (adjusted > 0) {
                released.set(candidateKey, adjusted);
                remaining -= adjusted;
              }
            }
          }
          releaseConsumption.set(event.eventKey, released);
          const consumed = [...released.values()].reduce((sum, amount) => sum + amount, 0);
          view.reservedMinor = Math.max(0, view.reservedMinor - consumed);
        }
        break;
      case "correction":
        // 纠正项必须指向可解析的原凭证；找不到目标时不改变任何余额。
        break;
    }
  }
  return view;
}

/**
 * 只有所有金额已知时才能执行硬上限。
 * 金额未知且设置了上限时返回可重试错误，运行方应暂停并询问，不能按零继续；超过上限返回不可重试错误。
 */
export function checkBudgetHardCap(options: {
  view: BudgetView;
  hardCapMinor: number | null;
}): ProductionResult<{ withinCap: boolean }> {
  const { view, hardCapMinor } = options;
  if (hardCapMinor === null) return productionOk({ withinCap: true });
  if (view.hasUnknownAmount) {
    return productionError(
      "out_of_range",
      "unknown amounts cannot coexist with a hard budget cap",
      { recoverable: true, details: { hardCapMinor } },
    );
  }
  const committed = view.reservedMinor + view.actualMinor;
  if (committed > hardCapMinor) {
    return productionError("out_of_range", "committed budget exceeds the hard cap", {
      recoverable: false,
      details: { committed, hardCapMinor },
    });
  }
  return productionOk({ withinCap: true });
}

// ── 运行命令：HTTP（I）和 Agent（C）共用的输入 ───────────────────────────────

/** 创建运行所需的计划、交付物、执行方式与幂等请求信息。 */
export const StartProductionRunInputSchema = z
  .object({
    projectId: PlanIdSchema,
    planRef: RunRefSchema,
    deliverableIds: z.array(PlanIdSchema).min(1).max(500),
    executionMode: ExecutionModeSchema,
    /** 调用方生成的幂等键；命令层按运行、requestId 与请求正文哈希去重。 */
    requestId: z.string().min(1).max(200),
    /** 预期运行记录修订号；相同请求重试时用于幂等校验。 */
    expectedRevision: NonNegativeIntSchema.default(0),
    actor: z.string().min(1).max(200),
  })
  .strict();
/** 已校验的运行启动命令。 */
export type StartProductionRunInput = z.infer<typeof StartProductionRunInputSchema>;

/** 回答决策时携带展示快照哈希，以拒绝过期页面提交。 */
export const ResolveRunDecisionInputSchema = z
  .object({
    runId: PlanIdSchema,
    decisionId: PlanIdSchema,
    displayedSnapshotHash: z.string().min(1).max(256),
    answer: DecisionAnswerSchema,
  })
  .strict();
/** 已校验的决策回答命令。 */
export type ResolveRunDecisionInput = z.infer<typeof ResolveRunDecisionInputSchema>;

/** 暂停、恢复或取消运行的命令输入。 */
export const ControlRunInputSchema = z
  .object({
    runId: PlanIdSchema,
    action: z.enum(["pause", "resume", "cancel"]),
    reason: z.string().max(2000).optional(),
    actor: z.string().min(1).max(200),
  })
  .strict();
/** 已校验的运行控制命令。 */
export type ControlRunInput = z.infer<typeof ControlRunInputSchema>;

/** 为运行关联计划提交一个新修订补丁。 */
export const ProposeRevisionInputSchema = z
  .object({
    runId: PlanIdSchema,
    patch: PlanPatchSchema,
    actor: z.string().min(1).max(200),
  })
  .strict();
/** 已校验的计划修订提案命令。 */
export type ProposeRevisionInput = z.infer<typeof ProposeRevisionInputSchema>;

/** 读取指定运行的命令输入。 */
export const ReadRunInputSchema = z.object({ runId: PlanIdSchema }).strict();
/** 已校验的运行读取命令。 */
export type ReadRunInput = z.infer<typeof ReadRunInputSchema>;

const RUN_COMMAND_SCHEMAS = {
  start: StartProductionRunInputSchema,
  decision: ResolveRunDecisionInputSchema,
  control: ControlRunInputSchema,
  revision: ProposeRevisionInputSchema,
  read: ReadRunInputSchema,
} as const;

/** 按命令类别选择对应 schema；失败返回 invalid_input 和至多 20 条校验问题。 */
export function validateRunCommand<K extends keyof typeof RUN_COMMAND_SCHEMAS>(
  kind: K,
  input: unknown,
): ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>> {
  const parsed = RUN_COMMAND_SCHEMAS[kind].safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "run command schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    }) as ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>>;
  }
  return productionOk(parsed.data) as ProductionResult<z.infer<(typeof RUN_COMMAND_SCHEMAS)[K]>>;
}
