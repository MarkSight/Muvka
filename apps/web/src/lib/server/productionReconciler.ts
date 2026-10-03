/**
 * 生产运行的唯一对账核心：把持久化的事实转成排队中的任务。
 *
 * 数据通道：任务完成回调、进程启动、低频补偿扫描 → `reconcileRun` → 事务内登记 operation
 * 与 outbox 事件 → `drainProductionOutbox` 交给 TaskCenter。三条入口共用同一函数，通知丢了也不会
 * 让运行永远卡住。
 * 对账判据：期望 operation 每次按计划重算（`expectedOperationsForPlan`），再与
 * `productionOperations` 里的行按 operationKey 比对。判定顺序固定，第一个命中的分支生效：
 * 已 succeeded → `reused`；registered/queued/running → `inFlight`；attempts 用尽 → `blocked`；
 * 依赖没全部 succeeded → `blocked`；其余才登记入队。
 * 成功去重看的是 operation 已成功这一事实，不是「有活动任务」。
 * 并发守卫：`(runId, operationKey, attempt)` 上有唯一索引，`registerOperation` 据此幂等；另一个
 * 对账器先登记时返回 `invalid_transition`，这里跳过而不算错误。状态流转按 attempt 定位行，不会
 * 误改到别的尝试上。
 * 修复动作：本模块只登记与入队，不修业务数据；重试靠 attempt 递增，attempts 用尽后要显式修复授权。
 * 迁移与 legacy 兼容（2026-09-11）：`schemaVersion >= 2` 的运行走原生音画工作流，不得创建
 * legacy-only 类型的 operation（tts、lipsync、voice_binding）；schemaVersion < 2 或为 null 的
 * 旧运行照旧对账 TTS/lipsync。这里是登记前的纵深防御，主要拦截在设计计划时。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import {
  type MarkArtLandDb,
  productionEvents,
  productionOperations,
  productionRuns,
} from "@markartland/db";
import {
  type GenerationMode,
  LEGACY_ONLY_KINDS,
  type OperationKey,
  type OperationKind,
  isLegacyOnlyKind,
  operationInputHash,
  operationKeyString,
} from "@markartland/shared";
import type { TaskCenter, TaskChangeEvent } from "@markartland/tasks";
import { and, eq, isNull } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { readCreativePlanRevision } from "./dataObjects/creativePlanCommands";
import {
  type RegisterOperationInput,
  groupOperationKey,
  markProductionOutboxDelivered,
  registerOperation,
  transitionOperation,
} from "./dataObjects/productionRunCommands";
import { readRunView } from "./productionRunReadModel";

/** 一条期望存在的 operation 及其依赖；依赖用 operation key 字符串表示，必须先 succeeded。 */
export interface ExpectedOperation {
  key: OperationKey;
  /** 必须先成功的 operation key 字符串列表。 */
  dependsOn: string[];
}

/** 一次对账的结果。 */
export interface ReconcileOutcome {
  runId: string;
  /** 对账时运行的持久化状态，直接取自 run 行。 */
  status: string;
  /** 本次新登记并入队的 operation；`attempt` 是最终尝试号，`taskId` 由 drain 阶段回填。 */
  enqueued: Array<{ operationKey: string; attempt: number; taskId: string | null }>;
  /** 已经 succeeded、被成功去重跳过的 operation key。 */
  reused: string[];
  /** 已有活动尝试（registered/queued/running），本次不动的 operation key。 */
  inFlight: string[];
  /** 本次没能推进的 operation 及原因；`*` 表示整条运行被整体挡住。 */
  blocked: Array<{ operationKey: string; reason: string }>;
  /** 运行要求但还没完成的交付物 id。 */
  missingDeliverables: string[];
  /** 已请求但还没解决的人工决策 id；非空时整条运行暂停对账。 */
  pendingDecisions: string[];
}

/** `productionRuns` 行的读取类型，对账各步共享。 */
type RunRow = typeof productionRuns.$inferSelect;

/**
 * 该 operation kind 是否只允许旧流程使用。
 * schemaVersion >= 2 的运行里，计划图出现这类 kind 就是错误；对账入队前会检查。
 */
export function isLegacyOperationKind(kind: OperationKind): boolean {
  return isLegacyOnlyKind(kind);
}

/**
 * 新运行不得创建的 legacy-only operation kind 列表。
 * 导出给测试和计划层校验用（校验发生在调用对账之前）。
 */
export const BLOCKED_LEGACY_KINDS: readonly string[] = LEGACY_ONLY_KINDS;

/**
 * 校验计划图里有没有 legacy-only operation kind（仅对 schemaVersion >= 2 的运行生效）。
 * 旧运行（< 2 或 null）直接放行。
 * @returns 命中时的阻断原因列表；计划合法时为空数组。
 */
export function checkPlanForLegacyOps(
  schemaVersion: number | null | undefined,
  operationKinds: readonly string[],
): string[] {
  if (!schemaVersion || schemaVersion < 2) return [];
  const blocked: string[] = [];
  for (const kind of operationKinds) {
    if (BLOCKED_LEGACY_KINDS.includes(kind)) {
      blocked.push(
        `Legacy operation kind '${kind}' is not allowed in schema v${schemaVersion} runs`,
      );
    }
  }
  return blocked;
}

/**
 * 由计划与运行参数算出这条运行应该有哪些 operation，以及它们的依赖。
 *
 * 每个生成组固定三步：`prepare_materials` → `generate_media` → `assess_quality`；原生音画运行
 * （schemaVersion >= 2）在后面追加 `repair_media`。每条交付物另加 `compose_timeline` →
 * `deliver_artifact`，其中 compose 依赖生成阶段最后一步（原生音画是 repair，旧流程是 assess）。
 * 传入的 groups / deliverables 由调用方按运行期望过滤好，本函数不再筛。
 */
export function expectedOperationsForPlan(input: {
  runId: string;
  planRevision: number;
  groups: Array<{ id: string; mode: string; shotIds?: string[] }>;
  deliverables?: Array<{ id: string; requiredShotIds: string[] }>;
  /** >= 2 时启用原生音画拓扑并阻断 legacy-only 类型。 */
  schemaVersion?: number;
}): ExpectedOperation[] {
  const expected: ExpectedOperation[] = [];
  const isNativeAV = (input.schemaVersion ?? 1) >= 2;

  for (const group of input.groups) {
    const prepare = groupOperationKey({
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: group.id,
      mode: group.mode as GenerationMode,
      operationType: "prepare_materials",
    });
    const generate = groupOperationKey({
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: group.id,
      mode: group.mode as GenerationMode,
      operationType: "generate_media",
    });
    expected.push({ key: prepare, dependsOn: [] });
    expected.push({ key: generate, dependsOn: [operationKeyString(prepare)] });
    expected.push({
      key: { ...generate, operationType: "assess_quality" },
      dependsOn: [operationKeyString(generate)],
    });

    // 原生音画运行在质检后追加修复步，让质检失败的媒体有机会重生成或修补。
    // 修复依赖 assess_quality 完成，否则拿不到质检证据没法决定怎么修。
    if (isNativeAV) {
      expected.push({
        key: { ...generate, operationType: "repair_media" },
        dependsOn: [operationKeyString({ ...generate, operationType: "assess_quality" })],
      });
    }
  }
  for (const deliverable of input.deliverables ?? []) {
    const groups = input.groups.filter((group) =>
      group.shotIds?.some((id) => deliverable.requiredShotIds.includes(id)),
    );
    const compose: OperationKey = {
      runId: input.runId,
      planRevision: input.planRevision,
      targetId: deliverable.id,
      operationType: "compose_timeline",
      inputHash: operationInputHash({
        planRevision: input.planRevision,
        deliverableId: deliverable.id,
      }),
    };

    // compose 依赖生成阶段的最后一步：原生音画是 repair_media，旧流程是 assess_quality。
    const lastGenStageOp = isNativeAV ? "repair_media" : "assess_quality";
    expected.push({
      key: compose,
      // 只挂到与交付物相关的那几个组上（groups 已在上面按 requiredShotIds 过滤）。
      dependsOn: expected
        .filter(
          (operation) =>
            operation.key.operationType === lastGenStageOp &&
            groups.some((group) => group.id === operation.key.targetId),
        )
        .map((operation) => operationKeyString(operation.key)),
    });
    expected.push({
      key: { ...compose, operationType: "deliver_artifact" },
      dependsOn: [operationKeyString(compose)],
    });
  }
  return expected;
}

/**
 * 纯决策核心：只依据传入的事实集合决定每条期望 operation 的去向，不写库、不读库。
 * 判定顺序即优先级：已成功 → 进行中 → attempts 用尽 → 依赖未满足 → 等决策 → 入队；
 * 第一个命中的分支生效，所以重复对账不会为同一条 operation 产生新尝试。
 */
export function computeReconcilePlan(input: {
  status: string;
  expected: ExpectedOperation[];
  succeededKeys: ReadonlySet<string>;
  inFlightKeys: ReadonlySet<string>;
  blockedByDecision: ReadonlySet<string>;
  exhaustedKeys?: ReadonlySet<string>;
  /** 已受理或未知提交的失败操作只能恢复，不得自动登记新的付费尝试。 */
  remoteReceiptKeys?: ReadonlySet<string>;
}): Pick<ReconcileOutcome, "enqueued" | "reused" | "inFlight" | "blocked"> {
  const enqueued: ReconcileOutcome["enqueued"] = [];
  const reused: string[] = [];
  const inFlight: string[] = [];
  const blocked: ReconcileOutcome["blocked"] = [];

  for (const operation of input.expected) {
    const keyString = operationKeyString(operation.key);
    if (input.succeededKeys.has(keyString)) {
      reused.push(keyString);
      continue;
    }
    if (input.inFlightKeys.has(keyString)) {
      inFlight.push(keyString);
      continue;
    }
    if (input.remoteReceiptKeys?.has(keyString)) {
      blocked.push({ operationKey: keyString, reason: "remote_receipt_pending" });
      continue;
    }
    if (input.exhaustedKeys?.has(keyString)) {
      blocked.push({ operationKey: keyString, reason: "attempts_exhausted" });
      continue;
    }
    const unmet = operation.dependsOn.filter((dependency) => !input.succeededKeys.has(dependency));
    if (unmet.length > 0) {
      blocked.push({ operationKey: keyString, reason: `dependency_unmet:${unmet.join(",")}` });
      continue;
    }
    if (input.blockedByDecision.has(keyString)) {
      blocked.push({ operationKey: keyString, reason: "waiting_decision" });
      continue;
    }
    enqueued.push({ operationKey: keyString, attempt: 0, taskId: null });
  }
  return { enqueued, reused, inFlight, blocked };
}

/**
 * 对账一条运行：读事实 → 纯决策 → 在一个事务里登记 attempt 并写入 outbox 入队事件。
 *
 * 幂等：同一批事实重复调用不会再登记任何东西，返回的 `enqueued` 为空。
 * 前置：运行必须存在；`context.projectId` 给了就必须与 run 的 projectId 一致。
 * 运行不是 `running` 或存在未解决决策时直接返回空结果（`blocked` 为 `*`），不登记任何 operation。
 * 计划读不出来按 `not_found` 失败；schemaVersion >= 2 时计划图含 legacy-only 类型按 `invalid_input` 失败。
 */
export function reconcileRun(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
): DomainResult<ReconcileOutcome> {
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) return domainFailure("not_found", "run not found");
  // 项目隔离：上下文带了项目就必须和 run 归属一致，防止跨项目对账。
  if (context.projectId && context.projectId !== run.projectId) {
    return domainFailure("invalid_input", "run belongs to a different project");
  }
  // schemaVersion >= 2 走原生音画流程，不得创建 legacy-only operation；缺省按 1 处理。
  const schemaVersion = run.schemaVersion ?? 1;

  const read = readRunView(db, run.id);
  if (!read.ok) return read;
  const { pendingDecisions, missingDeliverables } = read.value.view;
  if (run.status !== "running" || pendingDecisions.length > 0) {
    // pause 只是停止新提交；cancel 停止新工作但恢复流程仍能回收远端结果，两者都不在这里入队。
    return domainSuccess({
      runId: run.id,
      status: run.status,
      enqueued: [],
      reused: [],
      inFlight: [],
      blocked: [
        {
          operationKey: "*",
          reason: pendingDecisions.length > 0 ? "waiting_decision" : `run_${run.status}`,
        },
      ],
      missingDeliverables,
      pendingDecisions,
    });
  }

  const planRead = readCreativePlanRevision(db, run.projectId, {
    planId: run.planId,
    revision: run.planRevision,
  });
  if (!planRead.ok) {
    return domainFailure("not_found", "run plan is not readable");
  }
  const plan = planRead.value.plan;
  // 只对运行声明的交付物与相关生成组建期望；计划后来加的组不自动纳入。
  const deliverables = plan.deliverables.filter((item) =>
    run.expectedDeliverables.includes(item.id),
  );
  const requiredShots = new Set(deliverables.flatMap((item) => item.requiredShotIds));
  const expected = expectedOperationsForPlan({
    runId: run.id,
    planRevision: run.planRevision,
    groups: plan.groups.filter((group) => group.shotIds.some((id) => requiredShots.has(id))),
    deliverables,
    schemaVersion,
  });

  // legacy-only 拦截：schemaVersion >= 2 时再查一遍算出来的 operation 类型。
  // 计划层已经查过一次，这里是登记前的第二道；命中直接失败，不登记任何东西。
  if (schemaVersion >= 2) {
    const legacyErrors = checkPlanForLegacyOps(
      schemaVersion,
      expected.map((op) => op.key.operationType),
    );
    if (legacyErrors.length > 0) {
      return domainFailure("invalid_input", legacyErrors.join("; "));
    }
  }

  // 状态归并：succeeded 用于成功去重；三种进行中的状态都不再登记新尝试；
  // exhausted 单独拿出来，决策阶段报 attempts_exhausted 而不是继续入队。
  const opRows = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.runId, run.id))
    .all();
  const succeededKeys = new Set(
    opRows.filter((row) => row.state === "succeeded").map((row) => row.operationKey),
  );
  const inFlightKeys = new Set(
    opRows
      .filter(
        (row) => row.state === "registered" || row.state === "queued" || row.state === "running",
      )
      .map((row) => row.operationKey),
  );

  const decision = computeReconcilePlan({
    status: run.status,
    expected,
    succeededKeys,
    inFlightKeys,
    blockedByDecision: new Set<string>(),
    remoteReceiptKeys: new Set(
      opRows
        .filter((row) => row.remoteHandle && row.state !== "succeeded")
        .map((row) => row.operationKey),
    ),
    exhaustedKeys: new Set(
      opRows.filter((row) => row.state === "exhausted").map((row) => row.operationKey),
    ),
  });

  const outcome: ReconcileOutcome = {
    runId: run.id,
    status: run.status,
    ...decision,
    missingDeliverables,
    pendingDecisions,
  };

  if (decision.enqueued.length === 0) return domainSuccess(outcome);

  // 事务提交：登记 attempt 与写 outbox 事件必须在同一个 SQLite 事务里；
  // 并发对账靠唯一索引互相挡住，重复投递不会发生。
  const commit = db.transaction((tx) => {
    // 所有 operation/outbox 写入都必须走事务句柄。曾经误用外层连接，让本该一个事务的两次写入
    // 变成两次独立提交，中间崩溃就留下不一致。
    const txDb = tx as unknown as MarkArtLandDb;
    for (const pending of outcome.enqueued) {
      const spec = expected.find(
        (candidate) => operationKeyString(candidate.key) === pending.operationKey,
      );
      if (!spec) continue;
      // 事务内重读：决策快照之后才落下的受理回执也必须阻止新的 attempt。
      const receipt = txDb
        .select({ remoteHandle: productionOperations.remoteHandle })
        .from(productionOperations)
        .where(
          and(
            eq(productionOperations.runId, run.id),
            eq(productionOperations.operationKey, pending.operationKey),
          ),
        )
        .all()
        .find((row) => row.remoteHandle);
      if (receipt) {
        outcome.blocked.push({
          operationKey: pending.operationKey,
          reason: "remote_receipt_pending",
        });
        continue;
      }
      const registered = registerOperation(txDb, run, {
        operationKey: spec.key,
        // 原生音画运行的 generate_media 产出音画合一结果，记下标记供下游判断。
        nativeOutputKind:
          schemaVersion >= 2 && spec.key.operationType === "generate_media" ? "audio_video" : null,
      } satisfies RegisterOperationInput);
      if (!registered.ok) {
        // 另一个对账器先登记了同一条 — 跳过继续，不算失败。
        if (registered.code === "invalid_transition") continue;
        return { ok: false as const, failure: registered };
      }
      const attempt = registered.value.record.attempt;
      const enqueuedResult = transitionOperation(
        txDb,
        run.id,
        run.projectId,
        pending.operationKey,
        attempt,
        "queued",
      );
      if (!enqueuedResult.ok) return { ok: false as const, failure: enqueuedResult };
      pending.attempt = attempt;
      pending.taskId = enqueuedResult.value.record.taskId;
    }
    return { ok: true as const };
  });

  if (!commit.ok && commit.failure) return commit.failure;
  outcome.enqueued = outcome.enqueued.filter((operation) => operation.attempt > 0);
  return domainSuccess(outcome);
}

/** 低频补偿扫描：对每条运行中的 run 走一遍同一套对账。 */
export function compensationScan(
  db: MarkArtLandDb,
  context: OperationContext,
): DomainResult<{ scanned: number; outcomes: ReconcileOutcome[] }> {
  const rows = db
    .select({ id: productionRuns.id })
    .from(productionRuns)
    .where(eq(productionRuns.status, "running"))
    .all();
  const outcomes: ReconcileOutcome[] = [];
  for (const row of rows) {
    const outcome = reconcileRun(db, context, row.id);
    if (outcome.ok) outcomes.push(outcome.value);
  }
  return domainSuccess({ scanned: rows.length, outcomes });
}

/**
 * 单次 drain 的结果统计。
 */
export interface ProductionOutboxDrainResult {
  /** 扫到的未投递 outbox 事件数，包含被挡下的。 */
  scanned: number;
  /** 本次真正投递并回写投递标记的事件数。 */
  dispatched: number;
  /** TaskCenter 复用了既有任务、没有新建的事件数（投递完成但无新任务）。 */
  reused: number;
  /** 因运行状态、事件载荷或 operation 状态不满足而跳过的事件数；留给下次 drain 重试。 */
  blocked: number;
}

/**
 * 把已提交的 operation 意图投给 TaskCenter：先建任务，再推进 outbox 投递标记。
 *
 * 进程若在两步之间挂掉，下次 drain 会用同一 operation 身份命中 `createOrReuseByOperation`
 * 复用那个任务，不会重复生成。投递标记只是投递状态，operation 与事件正文都不动。
 * 运行不是 running、有待决策、载荷缺 operationKey/attempt、或对应 attempt 不在 queued 状态时
 * 一律记 `blocked` 跳过，不抛错。
 */
export function drainProductionOutbox(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
): DomainResult<ProductionOutboxDrainResult> {
  const rows = db
    .select()
    .from(productionEvents)
    .where(
      and(eq(productionEvents.type, "operation_enqueued"), isNull(productionEvents.dispatchedAt)),
    )
    .all();
  let dispatched = 0;
  let reused = 0;
  let blocked = 0;
  for (const event of rows) {
    // 运行已暂停、取消或等待决策时先不投递；事件留在表里，下次 drain 再看。
    const run = readRunView(db, event.runId);
    if (
      !run.ok ||
      run.value.view.status !== "running" ||
      run.value.view.pendingDecisions.length > 0
    ) {
      blocked += 1;
      continue;
    }
    // 载荷不完整（写过但形状不对）时不猜，留待人工处理。
    const payload = event.payload as { operationKey?: unknown; attempt?: unknown };
    if (typeof payload.operationKey !== "string" || !Number.isInteger(payload.attempt)) {
      blocked += 1;
      continue;
    }
    const operation = db
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.runId, event.runId),
          eq(productionOperations.operationKey, payload.operationKey),
          eq(productionOperations.attempt, payload.attempt as number),
        ),
      )
      .get();
    // 只有仍处于 queued 的 attempt 才值得投递：已经 running/succeeded/failed 的是状态推进
    // 漏掉的陈旧事件，重投会覆盖真实进度。
    if (!operation || operation.state !== "queued") {
      blocked += 1;
      continue;
    }
    // 任务去重按 `projectId` + `type` + payload 里的 `operationKey`/`attempt`，不看任务状态：
    // 进程崩溃后重跑会命中同一行任务复用，而不是新建一个。
    const taskResult = taskCenter.createOrReuseByOperation({
      operationKey: operation.operationKey,
      attempt: operation.attempt,
      projectId: operation.projectId,
      type: "production_operation",
      relatedObject: { kind: "production_operation", id: operation.id },
      payload: {
        runId: operation.runId,
        operationKey: operation.operationKey,
        attempt: operation.attempt,
      },
      description: `Production operation ${operation.operationKey}`,
    });
    // 投递标记只在 operation 仍是 queued 时回写成功，返回 false 不算投递完成，事件留到下次 drain。
    const marked = markProductionOutboxDelivered(db, {
      eventId: event.id,
      operationId: operation.id,
      taskId: taskResult.task.id,
    });
    if (marked) dispatched += 1;
    if (taskResult.reused) reused += 1;
  }
  return domainSuccess({ scanned: rows.length, dispatched, reused, blocked });
}

/**
 * 把 TaskCenter 的状态回调落到持久化 operation 上。
 *
 * 只处理 `production_operation` 类型的任务，其他类型返回 `handled: false` 不报错。
 * 任务载荷缺 runId/operationKey/attempt 时按 `invalid_input` 失败（没有身份就找不到 operation）。
 * 任务状态到 operation 状态的映射：running → running；succeeded → succeeded；failed/cancelled →
 * failed；其他状态不动。找不到对应 operation 或状态没变化都直接返回。
 * D-003：任务报成功之前必须已经落库 operation 完成（worker 先经由
 * `completeProductionOperation` 提交类型化输出），没有这条事实的成功回调按
 * `operation_failed` 报错交恢复流程，绝不用任务载荷拼一个假完成。
 */
export function handleProductionTaskChange(
  db: MarkArtLandDb,
  event: TaskChangeEvent,
): DomainResult<{ handled: boolean }> {
  if (event.task.type !== "production_operation") return domainSuccess({ handled: false });
  const payload = event.task.payload as {
    runId?: unknown;
    operationKey?: unknown;
    attempt?: unknown;
  };
  if (
    typeof payload.runId !== "string" ||
    typeof payload.operationKey !== "string" ||
    !Number.isInteger(payload.attempt)
  ) {
    return domainFailure(
      "invalid_input",
      "production operation task is missing its durable identity",
    );
  }
  const operation = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, payload.runId),
        eq(productionOperations.operationKey, payload.operationKey),
        eq(productionOperations.attempt, payload.attempt as number),
      ),
    )
    .get();
  if (!operation) return domainFailure("not_found", "production operation for task was not found");
  // 取消归到 failed：对重试语义来说两者都是「本次尝试没有产出」。
  const next =
    event.task.state === "running"
      ? "running"
      : event.task.state === "succeeded"
        ? "succeeded"
        : event.task.state === "failed" || event.task.state === "cancelled"
          ? "failed"
          : null;
  if (!next || operation.state === next) return domainSuccess({ handled: true });
  // D-003：生产任务只有在 operation 已经落库完成的前提下才能报成功（worker 返回前会通过
  // `completeProductionOperation` 提交类型化输出）。没有这条权威事实的成功事件，不允许用任务
  // 载荷拼出一个完成态——一律作为错误交给恢复流程处理。
  if (next === "succeeded" && operation.state !== "succeeded") {
    return domainFailure(
      "operation_failed",
      "task succeeded without a persisted operation completion (worker must commit outputs first)",
    );
  }
  // 任务载荷里的 outputRefs 只作为补充写入；既有 operation 没有输出时允许它补一份。
  const outputRefs = Array.isArray(event.task.payload?.outputRefs)
    ? event.task.payload.outputRefs.filter((value): value is string => typeof value === "string")
    : undefined;
  const changed = transitionOperation(
    db,
    operation.runId,
    operation.projectId,
    operation.operationKey,
    operation.attempt,
    next,
    {
      ...(outputRefs ? { outputRefs } : {}),
      taskId: event.task.id,
    },
  );
  if (!changed.ok) return changed;
  return domainSuccess({ handled: true });
}

/**
 * 启动、任务完成与低频补偿共用的一个唤醒入口：先对账全部运行，再投递 outbox。
 * 顺序不能反——drain 只投递已经 queued 的 operation，先对账才有可投递的东西。
 * 默认上下文按系统恢复身份构造（actor system、source recovery），调用方无需传。
 */
export function reconcileProductionRuns(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
  context: OperationContext = {
    actor: "system",
    source: "recovery",
    operationId: "production-recovery",
  },
): DomainResult<{ scanned: number; drained: ProductionOutboxDrainResult }> {
  const scan = compensationScan(db, context);
  if (!scan.ok) return scan;
  const drain = drainProductionOutbox(db, taskCenter);
  if (!drain.ok) return drain;
  return domainSuccess({ scanned: scan.value.scanned, drained: drain.value });
}

/** 进程级单例键：挂在 globalThis 上，跨热重载/多模块实例仍只保留一个补偿循环。 */
const RECOVERY_LOOP_KEY = "__markartland_production_reconcile_loop__";
/** 补偿循环的句柄；`stop` 只清定时器，不等待进行中的一轮结束。 */
type RecoveryLoop = { stop: () => void };

/**
 * 启动进程内唯一的低频补偿循环，返回已有的或新建的句柄（重复调用不会起第二个定时器）。
 * 每轮对账异常只记日志，不让循环退出；间隔下限 1000ms，缺省 30 秒，防止误传 0 变成忙等。
 */
export function startProductionReconcileLoop(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseByOperation">,
  intervalMs = 30_000,
): RecoveryLoop {
  const globals = globalThis as typeof globalThis & Record<string, RecoveryLoop | undefined>;
  const existing = globals[RECOVERY_LOOP_KEY];
  if (existing) return existing;
  const timer = setInterval(
    () => {
      try {
        reconcileProductionRuns(db, taskCenter);
      } catch (error) {
        console.error("[production-reconcile] compensation failed:", error);
      }
    },
    Math.max(1_000, intervalMs),
  );
  const loop = { stop: () => clearInterval(timer) };
  globals[RECOVERY_LOOP_KEY] = loop;
  return loop;
}
