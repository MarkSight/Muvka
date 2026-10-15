/**
 * 生产运行、操作尝试、运行事件与预算凭证的命令 owner（contracts.md RUN）。
 *
 * 数据通道：生产路由与 Agent（起停）→ 本模块；任务回调、进程启动、低频补偿扫描 →
 * `productionReconciler.ts` 的 `reconcileRun` → 本模块的登记与状态流转 →
 * `productionEvents` 作为运行事实来源。
 * 边界：只写运行聚合的库表；不做调度（归 `productionReconciler.ts`），不解析 provider。
 * 不变量：
 *   1. `productionRuns`、`productionOperations`、`productionEvents` 的写只在本模块；唤醒路径一律
 *      经 `reconcileRun`，不得另起任务创建；
 *   2. 并发用修订号或状态 CAS：`controlRun` 比 `expectedVersion`，`transitionOperation` 比旧状态，
 *      `completeProductionOperation` 比已持久化的输出；
 *   3. `productionEvents` 的 `seq` 按运行内已有最大值 +1；`(runId, requestId, requestHash)` 上有
 *      唯一索引，完全相同的请求重放会回读已有事件（`reused: true`），不重复追加；
 *   4. `productionOperations` 的逻辑键是 `operationKey`（编码见 `operationKeyString`）：每次尝试一行、
 *      `attempt` 从 1 递增；终态（succeeded/failed/exhausted）不得再改；
 *   5. 预算凭证只追加，`eventKey` 命中时按已存在处理，不覆盖；
 *   6. 远端回执（`remoteHandle`）一旦写入，重试不得再提交付费作业，只能按回执恢复或按类型失败。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * production_runs 与 production_budget 两个聚合的 command/query owner，注释里不得出现调用形态的表写入。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 */
import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MarkArtLandDb,
  productionBudgetEvents,
  productionEvents,
  productionOperations,
  productionRuns,
} from "@markartland/db";
import {
  ArtifactRefSchema,
  type BudgetEvent,
  type ControlRunInput,
  type GenerationMode,
  type OperationAttemptState,
  type OperationKey,
  type RunEvent,
  type RunEventType,
  type StartProductionRunInput,
  canonicalSnapshotJson,
  operationInputHash,
  operationKeyString,
  resolveOperationIdempotency,
  validateRunCommand,
} from "@markartland/shared";
import { newId, now } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { readCreativePlan } from "./creativePlanCommands";

/**
 * 运行聚合的不变量被破坏时抛出的不可恢复错误。
 *
 * 抛点都在写库自检（插入后读不回、事件正文不合法、计划与运行对不上等）；调用方不该捕获后继续走
 * 正常分支，只能让上层按数据事故处理。
 */
export class ProductionRunInvariantError extends Error {
  /**
   * `code` 是稳定机器码（如 `event_payload_invalid`），`detail` 写现场；两者都进 `message` 与日志。
   */
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`production run invariant violated (${code}): ${detail}`);
    this.name = "ProductionRunInvariantError";
  }
}

/** `productionRuns` 的行类型；运行创建与状态流转都返回它。 */
type RunRow = typeof productionRuns.$inferSelect;

/**
 * 计算一次启动请求的内容指纹，用于幂等判定。
 *
 * `deliverableIds` 先排序再哈希，所以交付物顺序不同不算新请求；`executionMode` 与计划修订
 * 参与哈希，任一变化都会按「同 requestId 不同内容」报冲突。
 */
export function startRequestHash(input: {
  planRef: { planId: string; revision: number };
  deliverableIds: string[];
  executionMode: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        planRef: input.planRef,
        deliverableIds: [...input.deliverableIds].sort(),
        executionMode: input.executionMode,
      }),
    )
    .digest("hex");
}

/**
 * 把事件行映射成共享 `RunEvent`。
 *
 * 行里存的 `operationId` 实际是操作键字符串，映射时放进 `operationKey`；正文不合法时抛
 * {@link ProductionRunInvariantError}，不返回半个对象。
 */
function rowToEvent(row: typeof productionEvents.$inferSelect): RunEvent {
  const parsed = RunEventSchema_parse(row);
  if (!parsed) {
    throw new ProductionRunInvariantError(
      "event_payload_invalid",
      `event ${row.id} does not match the shared RunEvent schema`,
    );
  }
  return parsed;
}

// 这里再导入一次共享 schema：解析入口统一走它，避免本模块自己重写一份事件字段校验。
import { RunEventSchema as RunEventSchemaImport } from "@markartland/shared";
/**
 * 用共享 schema 校验事件行；成功返回 `RunEvent`，失败返回 null（由调用方决定抛还是跳过）。
 *
 * `operationId`、`actor`、`requestId` 在库里可为 null，喂给 schema 前统一成 null 而不是省略。
 */
function RunEventSchema_parse(row: typeof productionEvents.$inferSelect): RunEvent | null {
  const candidate = {
    runId: row.runId,
    seq: row.seq,
    type: row.type as RunEventType,
    operationKey: row.operationId ?? null,
    payloadSchemaVersion: row.payloadSchemaVersion,
    payload: row.payload,
    actor: row.actor ?? null,
    requestId: row.requestId ?? null,
    createdAtMs: row.createdAt,
  };
  const result = RunEventSchemaImport.safeParse(candidate);
  return result.success ? result.data : null;
}

// ── 事件追加：运行内单调 seq + requestId 与正文哈希幂等 ─────────────────────────────────────

/**
 * 追加一条运行事件，`seq` 取运行内已有最大值 +1。
 *
 * 幂等：`(runId, requestId, requestHash)` 唯一。同一次逻辑请求重放时插入会撞唯一约束，此时回读
 * 同一 `requestId` 的事件按 `reused: true` 返回；正文哈希不一致或回读不到，抛
 * {@link ProductionRunInvariantError}（数据坏了，不是业务失败）。
 * 前置条件：`runId` 必须已存在，项目归属由调用方保证。
 */
export function appendRunEvent(
  db: MarkArtLandDb | DbTransaction,
  input: {
    runId: string;
    projectId: string;
    type: RunEventType;
    payload?: Record<string, unknown>;
    actor?: string | null;
    operationId?: string | null;
    requestId?: string | null;
    requestHash?: string | null;
  },
): DomainResult<RunEvent> {
  const seqs = db
    .select({ seq: productionEvents.seq })
    .from(productionEvents)
    .where(eq(productionEvents.runId, input.runId))
    .all()
    .map((row) => row.seq);
  const nextSeq = (seqs.length > 0 ? Math.max(...seqs) : 0) + 1;

  const id = newId("pev");
  const createdAt = now();
  try {
    db.insert(productionEvents)
      .values({
        id,
        projectId: input.projectId,
        runId: input.runId,
        seq: nextSeq,
        type: input.type,
        payloadSchemaVersion: 1,
        payload: input.payload ?? {},
        actor: input.actor ?? null,
        operationId: input.operationId ?? null,
        requestId: input.requestId ?? null,
        requestHash: input.requestHash ?? null,
        createdAt,
      })
      .run();
  } catch (error) {
    // 唯一约束撞上，说明同一逻辑请求已经追加过：回读持久化的那条按重放返回。
    const existing = input.requestId
      ? db
          .select()
          .from(productionEvents)
          .where(
            and(
              eq(productionEvents.runId, input.runId),
              eq(productionEvents.requestId, input.requestId),
            ),
          )
          .get()
      : undefined;
    if (existing) {
      if ((existing.requestHash ?? null) !== (input.requestHash ?? null)) {
        throw new ProductionRunInvariantError(
          "event_request_conflict",
          `request ${input.requestId} was already used with a different event body`,
        );
      }
      return domainSuccess(rowToEvent(existing), [], { reused: true });
    }
    throw error;
  }
  const row = db.select().from(productionEvents).where(eq(productionEvents.id, id)).get();
  if (!row) throw new ProductionRunInvariantError("event_missing", "event vanished after insert");
  return domainSuccess(rowToEvent(row));
}

// ── startProductionRun：先核对计划事实再建运行 ─────────────────────────────────────────

/**
 * 启动一次生产运行：先按 `requestId` 判幂等，再核对计划事实，最后建运行并发 `run_started`。
 *
 * 幂等：`(projectId, requestId, requestHash)` 命中已有运行返回 `reused: true`；同一 `requestId`
 * 换了计划或交付物报 `version_conflict`。
 * 前置条件：`context.projectId` 给了就必须与命令一致。失败语义：计划读不出来、planId 对不上，
 * 抛 {@link ProductionRunInvariantError}（项目计划已损坏）；计划修订号变了报 `version_conflict`；
 * 交付物不属于计划报 `invalid_input`。
 * 副作用：追加一行运行（`status: "running"`、`revision: 0`）与一条 `run_started` 事件。
 */
export function startProductionRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: unknown,
): DomainResult<{ run: RunRow; reused?: boolean }> {
  const parsed = validateRunCommand("start", input);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "invalid startProductionRun command", {
      retryable: false,
      details: parsed.details,
    });
  }
  const command: StartProductionRunInput = parsed.value;
  // 上下文与命令各带一个 projectId，不一致属于调用方拼错参数，不是数据问题。
  if (context.projectId && context.projectId !== command.projectId) {
    return domainFailure("invalid_input", "context projectId does not match the command", {
      retryable: false,
    });
  }

  // 幂等键含内容指纹：完全相同的请求返回已有运行；只有 requestId 相同则下一步报冲突。
  const requestHash = startRequestHash(command);
  const existing = db
    .select()
    .from(productionRuns)
    .where(
      and(
        eq(productionRuns.projectId, command.projectId),
        eq(productionRuns.requestId, command.requestId),
        eq(productionRuns.requestHash, requestHash),
      ),
    )
    .get();
  if (existing) {
    return domainSuccess({ run: existing }, [], { reused: true });
  }

  const sameRequestDifferentContent = db
    .select()
    .from(productionRuns)
    .where(
      and(
        eq(productionRuns.projectId, command.projectId),
        eq(productionRuns.requestId, command.requestId),
      ),
    )
    .all();
  if (sameRequestDifferentContent.length > 0) {
    return domainFailure(
      "version_conflict",
      "same requestId was already started with different plan/deliverables",
      { retryable: false, details: { requestId: command.requestId } },
    );
  }

  const id = newId("run");
  const at = now();
  // 场景取自计划事实，不从 id 字符串猜；计划读不出来或对不上说明项目数据坏了，直接抛。
  const planRead = readCreativePlan(db, command.projectId);
  if (!planRead.ok) {
    throw new ProductionRunInvariantError(
      "plan_missing",
      `plan ${command.planRef.planId} for project ${command.projectId} is not readable`,
    );
  }
  if (planRead.value.plan.planId !== command.planRef.planId) {
    throw new ProductionRunInvariantError(
      "plan_mismatch",
      `run references plan ${command.planRef.planId} but project holds ${planRead.value.plan.planId}`,
    );
  }
  if (planRead.value.plan.revision !== command.planRef.revision) {
    return domainFailure("version_conflict", "plan revision changed before the run started", {
      retryable: false,
      details: { currentRevision: planRead.value.plan.revision },
    });
  }
  // 交付物必须出自计划，否则运行一启动就注定缺件。
  const deliverableIds = new Set(planRead.value.plan.deliverables.map((item) => item.id));
  if (command.deliverableIds.some((id) => !deliverableIds.has(id))) {
    return domainFailure("invalid_input", "requested deliverable does not belong to the plan", {
      retryable: false,
    });
  }
  const inserted = db
    .insert(productionRuns)
    .values({
      id,
      projectId: command.projectId,
      scenario: planRead.value.scenario,
      planId: command.planRef.planId,
      planRevision: command.planRef.revision,
      status: "running",
      executionMode: command.executionMode,
      expectedDeliverables: command.deliverableIds,
      requestId: command.requestId,
      requestHash,
      revision: 0,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  void inserted;

  const run = db.select().from(productionRuns).where(eq(productionRuns.id, id)).get();
  if (!run) throw new ProductionRunInvariantError("run_missing", "run vanished after insert");
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type: "run_started",
    actor: command.actor,
    payload: { planRef: command.planRef, deliverableIds: command.deliverableIds },
  });
  return domainSuccess({ run });
}

// ── controlRun：运行修订号 CAS ───────────────────────────────────────────────────────────

/**
 * 暂停、恢复或取消一次运行，用修订号做 CAS。
 *
 * 失败语义：运行不存在或不属于 `context.projectId` → `not_found`（不区分，避免跨项目探测）；
 * 已处于终态（completed/cancelled）→ `invalid_transition`，只有「取消一个已取消的运行」按
 * `reused: true` 返回；`expectedVersion` 不匹配或写时修订号被挪动 → `version_conflict`
 * （`retryable: true`）。
 * 副作用：更新运行状态与 `controlIntent`、修订号 +1，并追加 `run_paused`／`run_resumed`／
 * `run_cancelled` 事件。非终态动作每次都会推进修订号，重复暂停不是幂等操作。
 */
export function controlRun(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: unknown,
): DomainResult<{ run: RunRow }> {
  if (!context.projectId?.trim()) {
    return domainFailure("invalid_input", "projectId is required");
  }
  const parsed = validateRunCommand("control", input);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "invalid controlRun command", {
      retryable: false,
      details: parsed.details,
    });
  }
  const command: ControlRunInput = parsed.value;
  const run = db
    .select()
    .from(productionRuns)
    .where(
      and(eq(productionRuns.id, command.runId), eq(productionRuns.projectId, context.projectId)),
    )
    .get();
  if (!run) return domainFailure("not_found", "run not found");
  // 跨项目访问按「不存在」返回：调用方不该从错误码分辨 run 是否真的存在。
  if (context.projectId !== run.projectId) {
    return domainFailure("not_found", "run not found");
  }
  if (run.status === "completed" || run.status === "cancelled") {
    if (run.status === "cancelled" && command.action === "cancel")
      return domainSuccess({ run }, [], { reused: true });
    return domainFailure("invalid_transition", "terminal run cannot be resumed or changed");
  }
  if (context.expectedVersion !== undefined && context.expectedVersion !== run.revision) {
    return domainFailure("version_conflict", "run changed after it was loaded", {
      retryable: true,
      details: { currentRevision: run.revision },
    });
  }

  const nextStatus =
    command.action === "pause" ? "paused" : command.action === "resume" ? "running" : "cancelled";
  const controlIntent = {
    action: command.action,
    reason: command.reason,
    actor: command.actor,
    atMs: now(),
  };
  // 写时再带一次修订号条件：从上面读到写入之间若有人先改了运行，这里就一行都改不到。
  const updated = db
    .update(productionRuns)
    .set({
      status: nextStatus,
      controlIntent,
      revision: run.revision + 1,
      updatedAt: now(),
    })
    .where(
      and(
        eq(productionRuns.id, run.id),
        eq(productionRuns.projectId, context.projectId),
        eq(productionRuns.revision, run.revision),
      ),
    )
    .run();
  if (updated.changes === 0) {
    return domainFailure("version_conflict", "run revision moved during control", {
      retryable: true,
    });
  }
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type:
      command.action === "pause"
        ? "run_paused"
        : command.action === "resume"
          ? "run_resumed"
          : "run_cancelled",
    actor: command.actor,
    payload: { reason: command.reason ?? null },
  });
  const next = db.select().from(productionRuns).where(eq(productionRuns.id, run.id)).get();
  return next
    ? domainSuccess({ run: next })
    : domainFailure("operation_failed", "run disappeared after control");
}

// ── 项目生命周期：取消在跑的运行、清除运行数据 ───────────────────────────────────────────

/**
 * 把项目下未终态的运行全部取消。
 *
 * 只允许在项目进回收站/清除的事务内调用。必须先停调度再让 TaskCenter 的取消观察者跑起来，
 * 否则观察者会把运行又唤醒回恢复流程。取消失败直接抛错，让外层事务整体回滚。
 */
export function cancelProjectProductionRuns(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): void {
  for (const run of db
    .select()
    .from(productionRuns)
    .where(eq(productionRuns.projectId, projectId))
    .all()) {
    if (run.status === "completed" || run.status === "cancelled") continue;
    const result = controlRun(
      db,
      { projectId, actor: "system", source: "recovery", operationId: `trash-${run.id}` },
      {
        runId: run.id,
        action: "cancel",
        actor: "system",
        reason: "project_deleted",
      },
    );
    if (!result.ok) throw new Error(result.message);
  }
}

/**
 * 删除项目下的预算凭证、事件、操作与运行行。
 *
 * 只允许项目彻底清除事务调用。删除顺序固定为子表 → 父表（凭证/事件/操作 → 运行），
 * 否则外键约束会挡住；调用前必须已用 {@link cancelProjectProductionRuns} 停掉在跑的运行。
 */
export function purgeProjectProductionRuns(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): void {
  db.delete(productionBudgetEvents).where(eq(productionBudgetEvents.projectId, projectId)).run();
  db.delete(productionEvents).where(eq(productionEvents.projectId, projectId)).run();
  db.delete(productionOperations).where(eq(productionOperations.projectId, projectId)).run();
  db.delete(productionRuns).where(eq(productionRuns.projectId, projectId)).run();
}

// ── 操作：稳定逻辑键 + 每次尝试一行 ──────────────────────────────────────────────────────

/**
 * 登记一次操作尝试的入参。
 */
export interface RegisterOperationInput {
  /** 逻辑操作身份；由 `operationKeyString` 编码成存储键。 */
  operationKey: OperationKey;
  /** 承载本次尝试的任务 id；null 表示尚未入队。 */
  taskId?: string | null;
  /** 输入快照引用；null 表示还没冻结快照。 */
  snapshotRef?: string | null;
  /**
   * 非 null 表示此次操作产出原生音视频合流；`"audio_video"` 对应 H3/Seedance 的原生输出。
   * null 表示沿用产出分离视频、音频轨的旧流程。
   */
  nativeOutputKind?: string | null;
}

/**
 * 登记一次操作尝试：同键同输入的已成功操作直接复用，其余按幂等判定开新尝试。
 *
 * 判定顺序固定：先看最新尝试是否已 `exhausted`（尝试用尽，需显式修复授权），再交给共享层的
 * `resolveOperationIdempotency`：输入哈希不同 → `invalid_input`（同键换了输入）；还在
 * registered/queued/running → `invalid_transition` 且 `retryable: true`；已成功 → `reused`；
 * 上次失败 → 新尝试。
 * 副作用：追加一行 `productionOperations`（`attempt` = 上一次 +1，初始 1）并追加
 * `operation_registered` 事件；复用时不写库。
 */
export function registerOperation(
  db: MarkArtLandDb | DbTransaction,
  run: RunRow,
  input: RegisterOperationInput,
): DomainResult<{ record: typeof productionOperations.$inferSelect; reused?: boolean }> {
  const keyString = operationKeyString(input.operationKey);
  // 最新尝试 = attempt 最大的那一行；幂等判定只看它。
  const existing = db
    .select()
    .from(productionOperations)
    .where(
      and(eq(productionOperations.runId, run.id), eq(productionOperations.operationKey, keyString)),
    )
    .all()
    .sort((a, b) => b.attempt - a.attempt)[0];

  // 尝试用尽是终态：自动重试会无限烧钱，必须由上层显式修复授权。
  if (existing?.state === "exhausted") {
    return domainFailure(
      "invalid_transition",
      "operation attempts exhausted; explicit repair authorization is required",
      { retryable: false },
    );
  }
  const decision = resolveOperationIdempotency({
    incoming: input.operationKey,
    existing: existing
      ? {
          operationKey: existing.operationKey,
          attempt: existing.attempt,
          state: existing.state as OperationAttemptState,
          inputHash: existing.inputHash,
          taskId: existing.taskId,
          remoteHandle: existing.remoteHandle,
          outputRefs: existing.outputRefs,
          updatedAtMs: existing.updatedAt,
        }
      : null,
  });

  if (decision.action === "conflict") {
    return domainFailure(
      decision.reason === "in_flight" ? "invalid_transition" : "invalid_input",
      decision.reason === "in_flight"
        ? "operation attempt is still in flight"
        : "operation key already used with different input",
      { retryable: decision.reason === "in_flight", details: { operationKey: keyString } },
    );
  }
  if (decision.action === "reuse") {
    if (!existing) {
      throw new ProductionRunInvariantError(
        "operation_missing",
        "reuse decision without an existing record",
      );
    }
    return domainSuccess({ record: existing }, [], { reused: true });
  }

  // attempt 从 1 开始；重试是新行，不覆盖旧尝试。
  const attempt = (existing?.attempt ?? 0) + 1;
  const id = newId("pop");
  db.insert(productionOperations)
    .values({
      id,
      projectId: run.projectId,
      runId: run.id,
      operationKey: keyString,
      attempt,
      inputHash: input.operationKey.inputHash,
      state: "registered",
      taskId: input.taskId ?? null,
      snapshotRef: input.snapshotRef ?? null,
      outputRefs: [],
      nativeOutputKind: input.nativeOutputKind ?? null,
      updatedAt: now(),
    })
    .run();
  const record = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.id, id))
    .get();
  if (!record) {
    throw new ProductionRunInvariantError("operation_missing", "operation vanished after insert");
  }
  appendRunEvent(db, {
    runId: run.id,
    projectId: run.projectId,
    type: "operation_registered",
    operationId: keyString,
    payload: { operationKey: keyString, attempt },
  });
  return domainSuccess({ record });
}

/**
 * 把一次操作尝试流转到下一状态，用「旧状态」做 CAS。
 *
 * 定位键是 `(runId, projectId, operationKey, attempt)`：先按 id 读，再带着旧状态写，写不到说明别人
 * 先改过。重复调用同一状态返回 `reused: true`，但若这次给了不同的 `outputRefs` 报
 * `version_conflict`；已是 succeeded/failed/exhausted 又要求改状态报 `invalid_transition`。
 * 副作用：更新行状态，并只在 `queued`／`succeeded`／`failed` 时追加对应事件（`running` 与
 * `exhausted` 不发事件）；事件 payload 带 outputRefs 与可选 outputs。
 */
export function transitionOperation(
  db: MarkArtLandDb | DbTransaction,
  runId: string,
  projectId: string,
  operationKey: string,
  attempt: number,
  next: "queued" | "running" | "succeeded" | "failed" | "exhausted",
  options: {
    outputRefs?: string[];
    taskId?: string | null;
    outputs?: Record<string, unknown>;
  } = {},
): DomainResult<{ record: typeof productionOperations.$inferSelect }> {
  const existing = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.projectId, projectId),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .get();
  if (!existing) return domainFailure("not_found", "operation attempt not found");
  if (existing.state === next) {
    if (
      options.outputRefs &&
      JSON.stringify(options.outputRefs) !== JSON.stringify(existing.outputRefs)
    ) {
      return domainFailure(
        "version_conflict",
        "operation completion already has different outputs",
      );
    }
    return domainSuccess({ record: existing }, [], { reused: true });
  }
  if (["succeeded", "failed", "exhausted"].includes(existing.state)) {
    return domainFailure("invalid_transition", "terminal operation attempt cannot be changed");
  }
  const updated = db
    .update(productionOperations)
    .set({
      state: next,
      updatedAt: now(),
      ...(options.outputRefs ? { outputRefs: options.outputRefs } : {}),
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    })
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.projectId, projectId),
        eq(productionOperations.state, existing.state),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .run();
  if (updated.changes === 0) return domainFailure("not_found", "operation attempt not found");

  const record = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, runId),
        eq(productionOperations.operationKey, operationKey),
        eq(productionOperations.attempt, attempt),
      ),
    )
    .get();
  if (!record) return domainFailure("not_found", "operation attempt not found");

  // running 与 exhausted 不发事件：running 由任务状态事件表达，exhausted 由工作流运行推进
  // （operationRuns.ts）直接落状态，都不经过本函数的事件分支。
  const eventType: RunEventType | null =
    next === "queued"
      ? "operation_enqueued"
      : next === "succeeded"
        ? "operation_succeeded"
        : next === "failed"
          ? "operation_failed"
          : null;
  if (eventType) {
    appendRunEvent(db, {
      runId,
      projectId,
      type: eventType,
      operationId: operationKey,
      payload: {
        operationKey,
        attempt,
        outputRefs: options.outputRefs ?? record.outputRefs,
        ...(options.outputs ? { outputs: options.outputs } : {}),
      },
    });
  }
  return domainSuccess({ record });
}

/**
 * 读一次操作最近一次成功尝试落下的服务输出。
 *
 * 数据来自 `operation_succeeded` 事件（`seq` 最大的那条）的 `payload.outputs`；没有成功事件、
 * 载荷缺 outputs 或不是普通对象时返回 null——null 只表示「没有可读输出」，不表示出错。
 */
export function getProductionOperationOutputs(
  db: MarkArtLandDb,
  runId: string,
  operationKey: string,
): Record<string, unknown> | null {
  const rows = db
    .select()
    .from(productionEvents)
    .where(
      and(
        eq(productionEvents.runId, runId),
        eq(productionEvents.operationId, operationKey),
        eq(productionEvents.type, "operation_succeeded"),
      ),
    )
    .all();
  const event = rows.sort((a, b) => b.seq - a.seq)[0];
  const outputs = event?.payload.outputs;
  return outputs && typeof outputs === "object" && !Array.isArray(outputs)
    ? (outputs as Record<string, unknown>)
    : null;
}

/**
 * 冻结一次操作尝试的输入快照，返回规范化的快照引用。
 *
 * `snapshotRef` 由 `canonicalSnapshotJson` 生成：对象键排序、剔除含凭证的键、去掉签名 URL 的
 * 查询串，所以同一份逻辑快照得到同一个引用。
 * 只写一次：已存在 `snapshotRef` 时，引用相同按 `reused: true` 返回，不同报 `version_conflict`；
 * 终态尝试不允许再写快照（`invalid_transition`）。
 * 定位只用 `(projectId, operationKey, attempt)`，所以 `context.projectId` 缺失直接
 * `invalid_input`。
 */
export function saveProductionOperationSnapshot(
  db: MarkArtLandDb,
  context: OperationContext,
  input: { operationKey: string; attempt: number; snapshot: Record<string, unknown> },
): DomainResult<{ snapshotRef: string }> {
  const projectId = context.projectId;
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const snapshotRef = canonicalSnapshotJson(input.snapshot);
  return db.transaction((tx) => {
    const current = tx
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.projectId, projectId),
          eq(productionOperations.operationKey, input.operationKey),
          eq(productionOperations.attempt, input.attempt),
        ),
      )
      .get();
    if (!current) return domainFailure("not_found", "operation attempt not found");
    if (current.snapshotRef)
      return current.snapshotRef === snapshotRef
        ? domainSuccess({ snapshotRef }, [], { reused: true })
        : domainFailure("version_conflict", "operation snapshot is immutable");
    if (["succeeded", "failed", "exhausted"].includes(current.state))
      return domainFailure("invalid_transition", "terminal operation has no writable snapshot");
    tx.update(productionOperations)
      .set({ snapshotRef, updatedAt: now() })
      .where(eq(productionOperations.id, current.id))
      .run();
    return domainSuccess({ snapshotRef });
  });
}

/**
 * 在任务报成功之前，原子提交操作输出与完成事实。
 *
 * 顺序：读操作与运行 → 已成功时按输出内容判重放 → 交付类操作校验 artifact → 流转 succeeded →
 * 写 `deliverable_completed`，全部期望交付物齐了就结束运行（`completed` + `run_completed`）。
 * 幂等：已成功且输出与持久化内容一致返回 `reused: true`，不一致报 `version_conflict`。
 * 取消语义：运行已取消时不再记 `deliverable_completed`，晚到的结果只留在候选项，绝不把取消变回完成。
 */
export function completeProductionOperation(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    operationKey: string;
    attempt: number;
    outputs: Record<string, unknown>;
    outputRefs?: string[];
  },
): DomainResult<{ completed: boolean }> {
  const projectId = context.projectId;
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return db.transaction((tx) => {
    const txDb = tx as unknown as MarkArtLandDb;
    const op = tx
      .select()
      .from(productionOperations)
      .where(
        and(
          eq(productionOperations.projectId, projectId),
          eq(productionOperations.operationKey, input.operationKey),
          eq(productionOperations.attempt, input.attempt),
        ),
      )
      .get();
    if (!op) return domainFailure("not_found", "operation attempt not found");
    if (op.state === "succeeded") {
      const prior = getProductionOperationOutputs(txDb, op.runId, op.operationKey);
      return prior && canonicalSnapshotJson(prior) === canonicalSnapshotJson(input.outputs)
        ? domainSuccess({ completed: true }, [], { reused: true })
        : domainFailure("version_conflict", "operation outputs conflict with persisted completion");
    }
    const run = tx.select().from(productionRuns).where(eq(productionRuns.id, op.runId)).get();
    if (!run) return domainFailure("not_found", "run not found");
    // 操作键的固定段序：runId::planRevision::operationType::targetId::inputHash，
    // 交付类操作的 targetId 就是交付物 id。
    const parts = op.operationKey.split("::");
    const deliverableId = parts[3];
    const artifact =
      parts[2] === "deliver_artifact" ? ArtifactRefSchema.safeParse(input.outputs.artifact) : null;
    // 交付必须是本轮计划修订里期望的交付物，防止拿旧修订或别人的产物充数。
    if (
      artifact &&
      (!artifact.success ||
        !deliverableId ||
        !run.expectedDeliverables.includes(deliverableId) ||
        artifact.data.planRevision !== run.planRevision)
    )
      return domainFailure(
        "invalid_input",
        "delivery must contain an artifact for this run revision",
      );
    const changed = transitionOperation(
      txDb,
      op.runId,
      projectId,
      op.operationKey,
      op.attempt,
      "succeeded",
      { outputs: input.outputs, outputRefs: input.outputRefs },
    );
    if (!changed.ok) return changed;
    // 取消后晚到的结果只留在候选项，绝不把取消翻回完成。
    if (artifact?.success && run.status !== "cancelled") {
      appendRunEvent(txDb, {
        runId: run.id,
        projectId,
        type: "deliverable_completed",
        operationId: op.operationKey,
        payload: { deliverableId, artifact: artifact.data },
        actor: context.actor,
      });
      const completed = new Set(
        tx
          .select()
          .from(productionEvents)
          .where(
            and(
              eq(productionEvents.runId, run.id),
              eq(productionEvents.type, "deliverable_completed"),
            ),
          )
          .all()
          .map((event) => event.payload.deliverableId),
      );
      // 完成判据是「事件里已记的交付物覆盖全部期望项」，不是「本次是新交付」。
      if (
        run.expectedDeliverables.length > 0 &&
        run.expectedDeliverables.every((id) => completed.has(id))
      ) {
        tx.update(productionRuns)
          .set({ status: "completed", revision: run.revision + 1, updatedAt: now() })
          .where(eq(productionRuns.id, run.id))
          .run();
        appendRunEvent(txDb, {
          runId: run.id,
          projectId,
          type: "run_completed",
          actor: context.actor,
          payload: { deliverableIds: run.expectedDeliverables },
        });
      }
    }
    return domainSuccess({ completed: true });
  });
}

/**
 * 预算凭证的唯一写入点，返回是否真的插入了新凭证。
 *
 * 与运行/事件写在一起，让 ownershipPolicy 对整个生产聚合只有一个命令边界；金额校验与上限判定都在
 * `productionBudget.ts`，这里只持久化已经决策好的不可变凭证。
 * 幂等：按 `eventKey` 唯一，命中已有凭证时不做任何修改，`false` 表示这次没有新增。
 */
export function appendProductionBudgetEvent(
  db: MarkArtLandDb | DbTransaction,
  input: {
    projectId: string;
    event: BudgetEvent;
  },
): boolean {
  // `amount === "unknown"` 是共享契约里的哨兵值：金额未知时置 amountUnknown 且金额列为 null，
  // 不能写成 0（0 与未知在账本里是两回事）。
  const result = db
    .insert(
      // 这里保持唯一写入点，不再开第二个预算仓储。
      productionBudgetEvents,
    )
    .values({
      id: newId("pbe"),
      projectId: input.projectId,
      runId: input.event.runId,
      operationKey: input.event.operationKey,
      attempt: input.event.attempt,
      type: input.event.type,
      currency: input.event.currency,
      amountMinor: input.event.amount === "unknown" ? null : input.event.amount,
      amountUnknown: input.event.amount === "unknown",
      quoteVersion: input.event.quoteVersion,
      sourceId: input.event.sourceId,
      eventKey: input.event.eventKey,
      reversalOf: input.event.reversalOf,
      createdAt: input.event.createdAtMs,
    })
    .onConflictDoNothing({ target: productionBudgetEvents.eventKey })
    .run();
  return result.changes === 1;
}

/**
 * 把 outbox 事件与它的 TaskCenter 任务行原子关联起来。
 *
 * 事务内两步：只给 `queued` 状态的操作回写 `taskId`（CAS，避免覆盖已推进的尝试），再给未投递的
 * 事件打 `dispatchedAt` 标记。返回值表示操作行是否真的被这次更新命中。
 */
export function markProductionOutboxDelivered(
  db: MarkArtLandDb,
  input: { eventId: string; operationId: string; taskId: string },
): boolean {
  const changed = db.transaction((tx) => {
    const txDb = tx as unknown as MarkArtLandDb;
    const operation = txDb
      .update(productionOperations)
      .set({ taskId: input.taskId, updatedAt: now() })
      .where(
        and(
          eq(productionOperations.id, input.operationId),
          eq(productionOperations.state, "queued"),
        ),
      )
      .run();
    txDb
      .update(productionEvents)
      .set({ dispatchedAt: now() })
      .where(and(eq(productionEvents.id, input.eventId), isNull(productionEvents.dispatchedAt)))
      .run();
    return operation.changes === 1;
  });
  return changed;
}

/**
 * 提交一被 provider 接受就落远端回执（还在跑的时候就写）。
 *
 * 重试路径读到回执后不得再提交付费作业：要么按回执恢复/对账（`videoRemoteRecovery.ts`），
 * 要么给类型化失败等人工处理。返回是否命中一行。
 */
export function recordProductionOperationReceipt(
  db: MarkArtLandDb,
  input: {
    runId: string;
    projectId: string;
    operationKey: string;
    attempt: number;
    remoteHandle: string;
  },
): boolean {
  const changed = db
    .update(productionOperations)
    .set({ remoteHandle: input.remoteHandle, updatedAt: now() })
    .where(
      and(
        eq(productionOperations.runId, input.runId),
        eq(productionOperations.projectId, input.projectId),
        eq(productionOperations.operationKey, input.operationKey),
        eq(productionOperations.attempt, input.attempt),
      ),
    )
    .run();
  return changed.changes === 1;
}

/**
 * 为一个计划分组构造稳定的操作键。
 *
 * `inputHash` 决定同键是否算同一次操作：`prepare_materials` 只看计划修订号（材料准备与模式无关）；
 * `generate_media` 还看生成模式与素材哈希——素材变了才是新操作，重跑同一个键只是重试。
 * 缺 `materialHash` 时按 null 参与哈希，不能省略。
 */
export function groupOperationKey(input: {
  runId: string;
  planRevision: number;
  groupId: string;
  mode: GenerationMode;
  operationType: "generate_media" | "prepare_materials";
  materialHash?: string;
}): OperationKey {
  return {
    runId: input.runId,
    planRevision: input.planRevision,
    targetId: input.groupId,
    operationType: input.operationType,
    inputHash:
      input.operationType === "prepare_materials"
        ? operationInputHash({ planRevision: input.planRevision })
        : operationInputHash({
            planRevision: input.planRevision,
            mode: input.mode,
            materialHash: input.materialHash ?? null,
          }),
  };
}

// 转出运行三表的句柄，调用方（如 `productionOperations.ts`）不必再从 `@markartland/db` 取。
export { productionEvents, productionOperations, productionRuns };
