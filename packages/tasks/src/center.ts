/**
 * 任务中心：所有异步工作都落成 `tasks` 表里的一行，由本模块负责调度、状态迁移与重试。
 *
 * 状态机：`pending → running → succeeded | failed | cancelled`；`retry` 把 failed 拉回
 * pending，`cancel` 可从 pending/running 落到 cancelled。worker 只执行、不写状态——
 * 迁移全部由本模块做，因此状态列只有一个写者。终态副作用不在这里做：宿主通过
 * `onTaskChange` 观察（生产环境见 `apps/web/src/lib/server/context.ts` 注册的
 * task-cancellation / task-failure observer）。
 *
 * 调度：每个 provider 池有并发、每分钟速率与健康三个闸门，另有跨池的全局上限；
 * 同一 tick 内按「优先级 → 项目公平 → 创建时间」挑任务，策略每次调度现读，改限额只影响
 * 新派发，不动已在跑的任务。`serialKey` 相同的任务不得同时运行。
 *
 * 租约：派发时写 `workerOwner` 与 `workerHeartbeatAt`，worker 每 10 秒续租；运行期超过
 * 30 秒没续上的 running 行才会被判为孤儿并取消。启动时例外：启动器的 Data Root 锁保证同一
 * 数据根只有一个进程，所以 `start()` 立即回收 `workerOwner` 不是本实例的 running 行（心跳新鲜
 * 也回收）。重启时 pending 任务保留（可继续跑），只有遗留的 running 行被回收。
 * 回收的去向取决于类型（D-214）：声明为「可续跑」的类型（`HOST_RESUMABLE_TASK_TYPES`，目前只有
 * `video_generation`）退回 `pending` 并在 payload 写 `hostRecovery` 标记（累计次数、来源），
 * 保留 `retryCount`、payload、关联对象，不发 cancelled；其余类型落 `cancelled`。同一任务最多
 * 退回 `HOST_RECOVERY_MAX_ATTEMPTS` 次，超限落 cancelled，避免反复崩溃的任务无限重投。
 * 退回不是重新提交：worker 读到标记后必须先对账远端状态，再决定接管、重提或转人工。
 * 对账判「未受理」后的重新入队（`requeueAfterReconciledAbsent`）复用同一机制与预算：任务已因
 * 「待确认」结束为 failed，恢复循环确认网关从未收到提交后，把它退回 pending 并写
 * `reason: "reconciled_absent"` 标记；预算耗尽则维持 failed 与原失败原因。
 *
 * 重试：错误对象带 `retry: { retry: false }` 时不重试，最多重试 `maxRetries` 次；不带
 * `retry` 字段的普通异常一律按可重试处理，所以鉴权、预算、非法输入这类不该重试的错误必须由
 * worker 显式标注。`retryCount` 计的是本行的重试次数，业务侧的「重试 = 新 attempt 新任务」不走这里。
 */

import {
  type DbTransaction,
  type MuvkaDb,
  and,
  desc,
  eq,
  inArray,
  isNull,
  sql,
  tasks,
} from "@muvka/db";
import {
  HOST_RECOVERY_MAX_ATTEMPTS,
  HOST_RECOVERY_PAYLOAD_KEY,
  type HostRecoveryMarker,
  type TaskState,
  type TaskType,
  TaskType as TaskTypeSchema,
  isHostResumableTaskType,
  newId,
  now,
  readHostRecoveryMarker,
} from "@muvka/shared";

/** `tasks` 表的一行（drizzle 推导），调用方拿到的任务对象就是它。 */
export type TaskRow = typeof tasks.$inferSelect;

/** 建任务行的输入；除 `projectId` 与 `type` 外都有默认值。 */
export interface CreateTaskInput {
  /** 项目归属，项目级查询与公平调度的分组键；私有创建域用 "" 占位（见 `scopeId`）。 */
  projectId: string;
  /**
   * 所属创建域 ID（首页会话式生成与项目选择 D-022）：创建域才是归属的唯一事实；
   * `projectId` 只是 NOT NULL 的兼容列，由创建域派生。私有创建域没有项目，`tasks.project_id`
   * 又是 NOT NULL，因此沿用空串哨兵。不传则写 null（老调用方保持原状）。
   */
  scopeId?: string;
  type: TaskType;
  /** 任务关联的业务对象（类型 + id），参与去重判定与界面展示。 */
  relatedObject?: { kind: string; id: string } | null;
  /** 指定的模型名；与 type、关联对象、payload 一起决定是否算「同一件事」。 */
  model?: string | null;
  description?: string;
  /** 任务负载，原样入库；去重时按排序后的 JSON 比较。 */
  payload?: Record<string, unknown>;
  /** 该行允许的重试次数，默认 2。业务上「重试=新任务」的链路显式传 0。 */
  maxRetries?: number;
}

/** 建任务的结果；`reused=true` 表示命中已有活动任务、没有新建行。 */
export interface CreateTaskResult {
  task: TaskRow;
  reused: boolean;
  resumed?: boolean;
}

/** 生产过程操作的任务输入：操作身份进 payload，用于跨终态的幂等去重。 */
export interface CreateOperationTaskInput extends CreateTaskInput {
  /** 稳定的操作身份，写进 payload 的 `operationKey`。 */
  operationKey: string;
  /** attempt 属于任务身份的一部分：一次恢复重试就是一条新任务行。 */
  attempt: number;
}

/** 交给 worker 的控制句柄。 */
export interface TaskWorkerControls {
  /**
   * 远端任务已被接受、worker 还在跟踪它时，提前交还 provider/全局提交额度。
   * 任务本身仍算在跑，直到 worker 结束——取消与 serial key 保护都还生效。
   */
  releaseSchedulingSlot(): void;
}

/**
 * 一类任务的执行函数，接收任务行与协作取消用的 AbortSignal（长轮询与 HTTP 请求要把
 * signal 透传下去，被取消时尽快退出）。worker 只回报成功或抛错，状态迁移、重试与取消
 * 全由任务中心负责。
 */
export type TaskWorker = (
  task: TaskRow,
  signal: AbortSignal,
  controls: TaskWorkerControls,
) => Promise<void>;

/** 任务变更事件类型：新建或状态/字段更新。 */
export type TaskChangeEventType = "created" | "updated";

/** 一次任务变更；`task` 是变更后的行，观察者据此决定业务副作用。 */
export interface TaskChangeEvent {
  type: TaskChangeEventType;
  task: TaskRow;
}

/**
 * 宿主注入的调度策略，让这个只管数据库的中心不必 import provider registry。
 * 每个方法在每次调度时现读，所以并发、速率、健康状态的变化下一 tick 就生效，
 * 不用重启，也不影响正在跑的任务。
 */
export interface PoolPolicy {
  /** 任务从哪个 provider 池取额度；null → 共享的本地池。 */
  poolKey(task: TaskRow): string | null;
  /** 池的实时并发上限。 */
  concurrency(poolKey: string): number;
  /** 池的实时每分钟请求数；0 = 不限。 */
  rateLimitPerMin(poolKey: string): number;
  /** 健康闸门；false 时该池的任务先压住（provider 不可用或被停用）。 */
  healthy(poolKey: string): boolean;
  /** 调度优先级，值越小越先派发。 */
  priority(task: TaskRow): number;
  /** 相同 serial key 的任务不能并行；null = 不串行。 */
  serialKey(task: TaskRow): string | null;
}

/** 任务中心的构造选项。 */
export interface TaskCenterOptions {
  /** 兜底轮询间隔，单位 ms，默认 1000；正常派发由 `requestTick` 微任务驱动。 */
  pollMs?: number;
  /** 旧版单池容量；未显式给 maxConcurrency/localConcurrency 时由它派生。 */
  concurrency?: number;
  /** 所有池合计的并发安全上限，默认 16。 */
  maxConcurrency?: number;
  /** 共享本地池（poolKey 为 null 的任务）的并发，默认取 concurrency/maxConcurrency。 */
  localConcurrency?: number;
  /** 部分覆盖默认调度策略；未给的项落到单池默认行为。 */
  policy?: Partial<PoolPolicy>;
  /** 任务变更观察者；抛错只记日志，不影响状态迁移。 */
  onTaskChange?: (event: TaskChangeEvent) => void;
}

/** 没有 provider 池的任务（导出、模型未解析等）使用的内部池 id。 */
const LOCAL_POOL = "__local__";
/** 速率窗口，单位 ms：按最近 60 秒的派发次数限流。 */
const RATE_WINDOW_MS = 60_000;
/** 执行租约有效期，单位 ms：心跳早于 `now - 30s` 的 running 行视为失主。 */
const TASK_LEASE_TTL_MS = 30_000;
/** worker 心跳间隔，单位 ms；必须明显小于租约有效期。 */
const TASK_HEARTBEAT_MS = 10_000;

/** 一个正在跑的任务在本进程内的记账。 */
interface InFlight {
  pool: string;
  /** 该任务所属项目，用于项目间公平调度。 */
  project: string;
  serialKey: string | null;
  controller: AbortController;
  /** 是否已提前交还调度额度（worker 报告远端已受理）；交还后不再占池并发。 */
  slotReleased: boolean;
  /** 心跳定时器；在 `run` 的 finally 里清掉，避免泄漏。 */
  leaseTimer?: ReturnType<typeof setInterval>;
}

/**
 * 统一任务中心与调度器：每份异步工作都是 `tasks` 里的一行，每个 provider 是一个受管执行池
 * （并发、速率、健康）。每 tick 贪心地选出可派发的 pending 任务，同时满足池内限额、项目间
 * 公平与任务优先级。限额现读现用，改限额只作用于新派发，不打扰正在跑的任务。
 */
export class TaskCenter {
  private workers = new Map<string, TaskWorker>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickScheduled = false;
  private inFlight = new Map<string, InFlight>();
  /** 每个池的派发时间戳滑动窗口，用于限流。 */
  private dispatchLog = new Map<string, number[]>();
  private readonly maxConcurrency: number;
  private readonly localConcurrency: number;
  private readonly policy: PoolPolicy;
  /** 本实例的 worker 身份，写进 `workerOwner`；与心跳一起判定租约归属。 */
  private readonly workerOwner = newId("worker");
  /** 为 false 且没有在跑的任务时，tick 跳过 pending 查询；本进程的状态变更都会置真。 */
  private dirty = true;
  /** 下一次租约回收的时间点（epoch ms）；避免每 tick 都全表扫 running 行。 */
  private nextLeaseSweepAt = 0;

  /**
   * 建中心；不启动定时器（要显式 `start()`）。`policy` 未给的部分落到单池默认：
   * 所有任务同池、并发取 localConcurrency、不限速、一律健康、无优先级、不串行，
   * 保持加调度器之前的行为。
   */
  constructor(
    private readonly db: MuvkaDb,
    private readonly options: TaskCenterOptions = {},
  ) {
    this.maxConcurrency = options.maxConcurrency ?? options.concurrency ?? 16;
    this.localConcurrency = options.localConcurrency ?? options.concurrency ?? this.maxConcurrency;
    // 默认策略让中心在所有任务上退化成一个共享本地池，保住加调度器之前的单池语义。
    this.policy = {
      poolKey: () => null,
      concurrency: () => this.localConcurrency,
      rateLimitPerMin: () => 0,
      healthy: () => true,
      priority: () => 0,
      serialKey: () => null,
      ...options.policy,
    };
  }

  /**
   * 登记一类任务的执行函数；后登记的覆盖先前的。必须在 `start()` 之前完成，
   * 否则对应类型的任务会一直停在 pending（调度时找不到 worker 就跳过）。
   */
  registerWorker(type: TaskType, worker: TaskWorker): void {
    this.workers.set(type, worker);
  }

  /**
   * 直接建一行任务，不做去重；需要防重复提交的入口用 {@link createOrReuseActive}。
   * 返回落库后重新读出的行（含默认值），并立刻触发一次派发与 created 事件。
   */
  create(input: CreateTaskInput): TaskRow {
    const row = this.newTaskRow(input);
    this.db.insert(tasks).values(row).run();
    const task = this.get(row.id) as TaskRow;
    this.notifyTaskChange("created", task);
    this.requestTick();
    return task;
  }

  /**
   * 建任务，除非同一件事已经有 pending/running 的行。所有界面入口共用的重复提交闸门。
   *
   * 「同一件事」= type、model、关联对象、业务 payload 排序 JSON 全等（见 {@link equivalentTask}）。
   * 默认只复用活动行。显式恢复时，仅重新排队此对象最近一次匹配的失败任务。
   */
  createOrReuseActive(input: CreateTaskInput, resumeLatestFailed = false): CreateTaskResult {
    // 读和写必须落在同一个 SQLite 写事务里：先 SELECT 再 INSERT 会让两个并发请求
    // 都读到「没有活动任务」，从而对同一个 provider 操作重复下单。
    const result = this.db.transaction(
      (tx) => {
        const existing = tx
          .select()
          .from(tasks)
          .where(
            and(eq(tasks.projectId, input.projectId), inArray(tasks.state, ["pending", "running"])),
          )
          .all()
          .find((task) => equivalentTask(task, input));
        if (existing) return { task: existing, reused: true } satisfies CreateTaskResult;

        if (resumeLatestFailed && input.relatedObject) {
          const latest = tx
            .select()
            .from(tasks)
            .where(
              and(
                eq(tasks.projectId, input.projectId),
                eq(tasks.type, input.type),
                sql`json_extract(${tasks.relatedObject}, '$.kind') = ${input.relatedObject.kind}`,
                sql`json_extract(${tasks.relatedObject}, '$.id') = ${input.relatedObject.id}`,
              ),
            )
            .orderBy(desc(tasks.createdAt), sql`rowid DESC`)
            .limit(1)
            .get();
          if (latest?.state === "failed" && equivalentTask(latest, input)) {
            const task = resetFailedTask(tx, latest.id);
            if (task) return { task, reused: true, resumed: true };
          }
        }

        const row = this.newTaskRow(input);
        tx.insert(tasks).values(row).run();
        const task = tx.select().from(tasks).where(eq(tasks.id, row.id)).get();
        if (!task) throw new Error(`Task insert did not persist: ${row.id}`);
        return { task, reused: false } satisfies CreateTaskResult;
      },
      { behavior: "immediate" },
    );
    if (!result.reused || result.resumed) {
      this.notifyTaskChange(result.resumed ? "updated" : "created", result.task);
      this.requestTick();
    }
    return result;
  }

  /**
   * 生产过程操作的事务性 outbox 闸门。与上面那个界面用的便捷闸门不同，这里查所有状态：
   * 一条已经投递的 outbox 意图不能因为首个任务已到终态就再建一个任务。新的 attempt 会带新的
   * `operationKey`，按构造就是另一条任务。
   *
   * 去重按 `projectId` + `type` + payload 里的 `operationKey`/`attempt`，不看状态；
   * 空 `operationKey` 或非正整数的 `attempt` 直接抛错，不建行。
   */
  createOrReuseByOperation(input: CreateOperationTaskInput): CreateTaskResult {
    if (!input.operationKey.trim()) throw new Error("operationKey must not be blank");
    if (!Number.isInteger(input.attempt) || input.attempt < 1) {
      throw new Error("attempt must be a positive integer");
    }
    const result = this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, input.projectId))
        .all()
        .find(
          (task) =>
            task.type === input.type &&
            typeof task.payload?.operationKey === "string" &&
            task.payload.operationKey === input.operationKey &&
            task.payload.attempt === input.attempt,
        );
      if (existing) return { task: existing, reused: true } satisfies CreateTaskResult;
      const row = this.newTaskRow({
        ...input,
        payload: {
          ...(input.payload ?? {}),
          operationKey: input.operationKey,
          attempt: input.attempt,
        },
      });
      tx.insert(tasks).values(row).run();
      const task = tx.select().from(tasks).where(eq(tasks.id, row.id)).get();
      if (!task) throw new Error(`Operation task insert did not persist: ${row.id}`);
      return { task, reused: false } satisfies CreateTaskResult;
    });
    if (!result.reused) {
      this.notifyTaskChange("created", result.task);
      this.requestTick();
    }
    return result;
  }

  /**
   * 拼一行新任务（未落库）。新行一律 `pending`，重试计数归零，`maxRetries` 默认 2；
   * `type` 过一遍 `TaskType` schema，非法类型在入库前就抛错。
   */
  private newTaskRow(input: CreateTaskInput): typeof tasks.$inferInsert {
    return {
      id: newId("tsk"),
      projectId: input.projectId,
      scopeId: input.scopeId ?? null,
      type: TaskTypeSchema.parse(input.type),
      relatedObject: input.relatedObject ?? null,
      model: input.model ?? null,
      description: input.description ?? "",
      state: "pending",
      startTime: null,
      endTime: null,
      failureReason: null,
      retryCount: 0,
      maxRetries: input.maxRetries ?? 2,
      payload: input.payload ?? {},
      workerOwner: null,
      workerHeartbeatAt: null,
      createdAt: now(),
    };
  }

  /** 按 id 读一行；不存在返回 `undefined`。 */
  get(id: string): TaskRow | undefined {
    return this.db.select().from(tasks).where(eq(tasks.id, id)).get();
  }

  /** 列出某项目的任务；给了 `states` 就按状态过滤，否则返回全部历史。 */
  list(projectId: string, states?: TaskState[]): TaskRow[] {
    const where = states
      ? and(eq(tasks.projectId, projectId), inArray(tasks.state, states))
      : eq(tasks.projectId, projectId);
    return this.db.select().from(tasks).where(where).all();
  }

  /**
   * 把 failed 的任务重新排进队列（任务中心界面上的重试入口）。非 failed 状态原样返回，
   * 不改动。`retryCount` 加一，计入 `maxRetries`。
   * 只按 id 操作，项目归属由调用方校验（route 层先查 `task.projectId`）。
   */
  retry(id: string): TaskRow | undefined {
    const updated = resetFailedTask(this.db, id);
    if (!updated) return this.get(id);
    this.notifyTaskChange("updated", updated);
    this.requestTick();
    return updated;
  }

  /**
   * 对账确认「远端从未收到该提交」后，把已 failed 的可续跑任务重新入队一次（D-211/D-214）。
   *
   * 只处理 `HOST_RESUMABLE_TASK_TYPES` 且当前为 failed 的行，其余原样返回。与启动 / 租约回收共用
   * `HOST_RECOVERY_MAX_ATTEMPTS` 的累计计数：耗尽则保持 failed 与原失败原因。`retryCount`、payload
   * 其余字段与关联对象不变，不发 cancelled；条件更新保证并发调用只入队一次。
   * 只改任务状态：预占与候选不在这里处理，worker 续跑时按标记先对账再决定提交。
   */
  requeueAfterReconciledAbsent(id: string): TaskRow | undefined {
    const task = this.get(id);
    if (!task || task.state !== "failed" || !isHostResumableTaskType(task.type)) return task;
    const previousCount = readHostRecoveryMarker(task.payload)?.count ?? 0;
    if (previousCount >= HOST_RECOVERY_MAX_ATTEMPTS) return task;
    const updated = this.db
      .update(tasks)
      .set({
        state: "pending",
        startTime: null,
        endTime: null,
        failureReason: null,
        workerOwner: null,
        workerHeartbeatAt: null,
        payload: {
          ...task.payload,
          [HOST_RECOVERY_PAYLOAD_KEY]: {
            count: previousCount + 1,
            reason: "reconciled_absent",
            at: Date.now(),
          } satisfies HostRecoveryMarker,
        },
      })
      .where(and(eq(tasks.id, id), eq(tasks.state, "failed")))
      .returning()
      .get();
    if (!updated) return this.get(id);
    this.notifyTaskChange("updated", updated);
    this.requestTick();
    return updated;
  }

  /**
   * 取消任务。排队中的直接落 cancelled（永远不会再派发）；运行中的先写 cancelled，
   * 再对 worker 的 AbortSignal 发中止信号——池额度等 worker 真正返回时才释放。
   * 已 succeeded/cancelled 的任务不动，重复调用没有副作用。
   * 只按 id 操作，项目归属由调用方校验（route 层先查 `task.projectId`）。
   */
  cancel(id: string): void {
    const task = this.get(id);
    if (!task || task.state === "succeeded" || task.state === "cancelled") return;
    this.db
      .update(tasks)
      // failureReason 在取消时只可能是自动重排留下的旧尝试原因，随终态清掉。
      .set({
        state: "cancelled",
        endTime: now(),
        failureReason: null,
        workerOwner: null,
        workerHeartbeatAt: null,
      })
      .where(eq(tasks.id, id))
      .run();
    const updated = this.get(id);
    if (updated) this.notifyTaskChange("updated", updated);
    const running = this.inFlight.get(id);
    running?.controller.abort();
    this.releaseSchedulingSlot(id);
  }

  /**
   * 取消一个项目里所有未完成的（pending + running）任务；返回取消条数。
   * 终态任务不受影响。
   */
  cancelAll(projectId: string): { cancelled: number } {
    const unfinished = this.list(projectId, ["pending", "running"]);
    for (const task of unfinished) this.cancel(task.id);
    const cancelled = new Set(unfinished.map((task) => task.id));
    // purge 先提交数据库清理，任务行此时可能已不存在；内存执行仍由项目归属中止。
    // 不依赖已删行回查，也不影响其他项目的 worker。
    for (const [id, running] of this.inFlight) {
      if (running.project !== projectId || running.controller.signal.aborted) continue;
      running.controller.abort();
      this.releaseSchedulingSlot(id);
      cancelled.add(id);
    }
    return { cancelled: cancelled.size };
  }

  /**
   * 从队列历史里删掉一条已到终态的任务行（界面上的删除入口）。
   * pending/running 一律不删：它的结果或失败记录还归 worker 所有。返回是否真删了。
   * 项目不匹配也返回 false，避免跨项目误删。
   */
  remove(id: string, projectId: string): boolean {
    const task = this.get(id);
    if (!task || task.projectId !== projectId) return false;
    if (task.state === "pending" || task.state === "running") return false;
    this.db.delete(tasks).where(eq(tasks.id, id)).run();
    return true;
  }

  /**
   * 启动兜底定时器并立刻触发一次派发；已有定时器时重复调用无效果。
   * 启动前先回收遗留租约：启动器持有 Data Root 锁，同一数据根同一时刻只有一个应用进程，
   * 所以此刻库里 `workerOwner` 不是本实例的 running 行必然是上一个进程留下的，
   * 即使心跳还新鲜也立即回收，不再等 30 秒 TTL 与 10 秒扫描。
   * 运行期的周期扫描仍只按 TTL 回收（见 `tick`），不改租约语义。
   */
  start(): void {
    if (this.timer) return;
    this.cancelPersistedUnfinished({ reclaimForeignOwners: true });
    this.timer = setInterval(() => this.safeTick(), this.options.pollMs ?? 1000);
    this.requestTick();
  }

  /** 停掉定时器（不中止在跑的任务）；`stop` 后 `requestTick` 不再派发。 */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 回收失主的租约：把本进程没有在跑、且心跳缺失或超时的 running 行改成 cancelled
   * （可续跑类型退回 pending，见类注释的 D-214）；
   * `reclaimForeignOwners`（仅 `start` 传入）时，`workerOwner` 不等于本实例的 running 行不看心跳一律回收。
   * 排队中的任务不动——它是持久工作，重启后可以继续跑；只有 running 行代表一次可能
   * 已经丢失 owner 的执行（远端 provider 任务也许还在进行）。
   *
   * 写回时按读到的 owner 与心跳值做条件更新：别的 worker 可能在这中间续租或抢占，
   * 只有与观察到的一模一样的租约才允许被回收。
   */
  private cancelPersistedUnfinished(options: { reclaimForeignOwners?: boolean } = {}): void {
    const timestamp = Date.now();
    const staleBefore = timestamp - TASK_LEASE_TTL_MS;
    const stale = this.db
      .select({
        id: tasks.id,
        workerOwner: tasks.workerOwner,
        workerHeartbeatAt: tasks.workerHeartbeatAt,
        type: tasks.type,
        payload: tasks.payload,
      })
      .from(tasks)
      // 排队中的任务是持久的，进程重启后可以安全继续。
      // 只有 running 行代表一次可能已经丢了 owner 的执行——远端 provider 任务也许还在跑。
      .where(eq(tasks.state, "running"))
      .all()
      .filter(
        (t) =>
          !this.inFlight.has(t.id) &&
          ((options.reclaimForeignOwners && t.workerOwner !== this.workerOwner) ||
            !t.workerOwner ||
            !t.workerHeartbeatAt ||
            t.workerHeartbeatAt < staleBefore),
      );
    const reason: HostRecoveryMarker["reason"] = options.reclaimForeignOwners
      ? "restart"
      : "lease_expired";
    for (const task of stale) {
      const previousCount = readHostRecoveryMarker(task.payload)?.count ?? 0;
      const resume =
        isHostResumableTaskType(task.type) && previousCount < HOST_RECOVERY_MAX_ATTEMPTS;
      const updated = this.db
        .update(tasks)
        .set(
          resume
            ? {
                // 退回续跑：这一次尝试的起止时间随租约清掉，retryCount 不变（回收不是失败重试）。
                state: "pending",
                startTime: null,
                endTime: null,
                failureReason: null,
                workerOwner: null,
                workerHeartbeatAt: null,
                payload: {
                  ...task.payload,
                  [HOST_RECOVERY_PAYLOAD_KEY]: {
                    count: previousCount + 1,
                    reason,
                    at: timestamp,
                  } satisfies HostRecoveryMarker,
                },
              }
            : {
                state: "cancelled",
                endTime: now(),
                failureReason: null,
                workerOwner: null,
                workerHeartbeatAt: null,
              },
        )
        // 读完之后可能有别的 worker 续租或抢占这一行，
        // 因此只回收与刚才观察到的一模一样的租约。
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.state, "running"),
            task.workerOwner === null
              ? isNull(tasks.workerOwner)
              : eq(tasks.workerOwner, task.workerOwner),
            task.workerHeartbeatAt === null
              ? isNull(tasks.workerHeartbeatAt)
              : eq(tasks.workerHeartbeatAt, task.workerHeartbeatAt),
          ),
        )
        .returning()
        .get();
      if (updated) {
        this.dirty = true;
        this.notifyTaskChange("updated", updated);
      }
    }
    this.nextLeaseSweepAt = timestamp + TASK_HEARTBEAT_MS;
  }

  /** 任务所属池；策略不给池就是本地池。 */
  private poolOf(task: TaskRow): string {
    return this.policy.poolKey(task) ?? LOCAL_POOL;
  }
  /** 池的并发上限；本地池用构造参数，其它池现读策略。 */
  private limitFor(pool: string): number {
    return pool === LOCAL_POOL ? this.localConcurrency : this.policy.concurrency(pool);
  }
  /** 池的每分钟限额；本地池固定 0，即不限速、不走策略。 */
  private rpmFor(pool: string): number {
    return pool === LOCAL_POOL ? 0 : this.policy.rateLimitPerMin(pool);
  }
  /** 池的健康闸门；本地池恒为健康，不走策略。 */
  private healthyFor(pool: string): boolean {
    return pool === LOCAL_POOL ? true : this.policy.healthy(pool);
  }

  /**
   * 请求一次尽快的调度：标记 dirty，并把一次 tick 排进微任务。
   * 未 `start()` 时只标记不派发；同一轮里多次请求合并成一次 tick（`tickScheduled` 去重）。
   */
  private requestTick(): void {
    this.dirty = true;
    if (!this.timer || this.tickScheduled) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      if (this.timer) this.safeTick();
    });
  }

  /**
   * 只管发起的调度轮：tick 是异步的，而调用点（定时器、微任务）没有 await 它，
   * 一旦 reject（例如读 pending 任务时数据库瞬时出错）就会变成 unhandled rejection 并
   * 让进程退出（Node >= 15）。这里吞掉异常记日志，下一轮轮询再试。
   */
  private safeTick(): void {
    this.tick().catch((error) => {
      console.error("[task-center] scheduling pass failed:", error);
    });
  }

  /**
   * 提前交还某任务的调度额度：worker 报告远端任务已受理后调用一次，重复调用无效果。
   * 只是让出并发名额（并触发一次派发），任务仍在 `inFlight` 里，取消与 serial key 保护不变。
   */
  private releaseSchedulingSlot(id: string): void {
    const running = this.inFlight.get(id);
    if (!running || running.slotReleased) return;
    running.slotReleased = true;
    this.requestTick();
  }

  /** 该池在最近一个速率窗口内的派发次数；读取时顺手过掉窗口外的旧时间戳。 */
  private recentDispatchCount(pool: string): number {
    const cutoff = Date.now() - RATE_WINDOW_MS;
    const log = (this.dispatchLog.get(pool) ?? []).filter((ts) => ts >= cutoff);
    this.dispatchLog.set(pool, log);
    return log.length;
  }

  /**
   * 一次调度轮：贪心地挑出可派发的 pending 任务。
   *
   * 池内看并发、速率、健康；系统级看全局上限、任务优先级与项目公平（已经在用某池额度的项目
   * 让位给还没用的，避免单个项目独占 provider）。挑完统一 `Promise.all` 派发。
   * 未注册 worker 的类型会被跳过（永远不跑），它们不阻塞其他任务。
   * 本方法是 public 的：测试与宿主可以主动触发一轮。
   */
  async tick(): Promise<void> {
    // 新鲜的租约要能扛过一次快速重启，但在本实例空闲或提交额度满时也得照常过期，
    // 否则失主任务会一直挂在 running。
    if (Date.now() >= this.nextLeaseSweepAt) this.cancelPersistedUnfinished();
    // 快路径：上次 tick 之后什么都没变，也没有在跑的任务，不必查库。
    if (!this.dirty && this.inFlight.size === 0) return;

    let freeGlobal =
      this.maxConcurrency -
      [...this.inFlight.values()].filter((running) => !running.slotReleased).length;
    if (freeGlobal <= 0) return;

    // 现算的活动计数：按池、按（池，项目）两级，另收集占用的 serial key。
    const active = new Map<string, number>();
    const activePP = new Map<string, number>();
    const activeSerial = new Set<string>();
    for (const f of this.inFlight.values()) {
      if (!f.slotReleased) {
        active.set(f.pool, (active.get(f.pool) ?? 0) + 1);
        const k = `${f.pool}\0${f.project}`;
        activePP.set(k, (activePP.get(k) ?? 0) + 1);
      }
      if (f.serialKey) activeSerial.add(f.serialKey);
    }

    const candidates = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.state, "pending"))
      .all()
      .filter((t) => !this.inFlight.has(t.id) && this.workers.has(t.type));
    if (candidates.length === 0) {
      this.dirty = false; // 没有待办，后续定时 tick 可以安全跳过查询
      return;
    }

    // 预估值把本轮已挑中的任务也算进去，让公平与限额在单次 pass 内就成立（而非跨 pass 才收敛）。
    const dispatchedThisTick = new Map<string, number>();
    const serialThisTick = new Set<string>();
    const toRun: TaskRow[] = [];
    const remaining = new Set(candidates);

    while (freeGlobal > 0 && remaining.size > 0) {
      let best: TaskRow | null = null;
      let bestRank: [number, number, number] | null = null;

      for (const task of remaining) {
        const pool = this.poolOf(task);
        if (!this.healthyFor(pool)) continue;
        if ((active.get(pool) ?? 0) >= this.limitFor(pool)) continue;
        const serialKey = this.policy.serialKey(task);
        // 已在跑的与本轮已挑中的 serial key 都要让开：同一媒体目标只允许一个写者。
        if (serialKey && (activeSerial.has(serialKey) || serialThisTick.has(serialKey))) continue;
        const rpm = this.rpmFor(pool);
        if (
          rpm > 0 &&
          this.recentDispatchCount(pool) + (dispatchedThisTick.get(pool) ?? 0) >= rpm
        ) {
          continue;
        }
        // 排序键：优先级 → 该（池，项目）已占额度 → 创建时间。
        const fairness = activePP.get(`${pool}\0${task.projectId}`) ?? 0;
        const rank: [number, number, number] = [
          this.policy.priority(task),
          fairness,
          task.createdAt,
        ];
        if (!bestRank || lessThan(rank, bestRank)) {
          best = task;
          bestRank = rank;
        }
      }

      if (!best) break; // 眼下没有可派发的（限额、健康或速率挡着）
      remaining.delete(best);
      const pool = this.poolOf(best);
      const serialKey = this.policy.serialKey(best);
      active.set(pool, (active.get(pool) ?? 0) + 1);
      activePP.set(`${pool}\0${best.projectId}`, fairnessNext(activePP, pool, best.projectId));
      dispatchedThisTick.set(pool, (dispatchedThisTick.get(pool) ?? 0) + 1);
      if (serialKey) serialThisTick.add(serialKey);
      toRun.push(best);
      freeGlobal -= 1;
    }

    await Promise.all(toRun.map((t) => this.run(t)));
  }

  /** 记一次派发时间戳用于限流；本地池不限速，不记。 */
  private recordDispatch(pool: string): void {
    if (pool === LOCAL_POOL) return;
    const log = this.dispatchLog.get(pool) ?? [];
    log.push(Date.now());
    this.dispatchLog.set(pool, log);
  }

  /**
   * 跑一个任务：先原子抢占 pending 行，再执行 worker，最后按结果落到终态。
   *
   * 抢占失败（`changes !== 1`）说明别的进程抢先认领了这一行，本进程绝不能执行对应副作用，
   * 直接退出并把名额还回去。抢占成功才写心跳、通知 updated。执行结束后：signal 被中止
   * 记取消；否则若行还在 running（worker 可能自己改过状态）记 succeeded；抛错则走
   * {@link failOrRetry}。finally 里清心跳定时器、移出 `inFlight` 并再触发一次派发。
   */
  private async run(task: TaskRow): Promise<void> {
    const worker = this.workers.get(task.type);
    if (!worker) return;
    const pool = this.poolOf(task);
    const serialKey = this.policy.serialKey(task);
    const controller = new AbortController();
    this.inFlight.set(task.id, {
      pool,
      project: task.projectId,
      serialKey,
      controller,
      slotReleased: false,
    });
    const claim = this.db
      .update(tasks)
      .set({
        state: "running",
        startTime: now(),
        workerOwner: this.workerOwner,
        workerHeartbeatAt: now(),
      })
      // 在本 worker 到达数据库之前，另一个进程可能也选中了同一行 pending。
      // 状态条件让抢占变成原子操作；抢不到绝不能执行 provider 副作用。
      .where(and(eq(tasks.id, task.id), eq(tasks.state, "pending")))
      .run();
    if (claim.changes !== 1) {
      this.inFlight.delete(task.id);
      this.requestTick();
      return;
    }
    this.recordDispatch(pool);
    const leaseTimer = setInterval(
      () => this.refreshTaskLease(task.id, controller),
      TASK_HEARTBEAT_MS,
    );
    const claimed = this.inFlight.get(task.id);
    if (claimed) claimed.leaseTimer = leaseTimer;
    else clearInterval(leaseTimer);
    const running = this.get(task.id);
    if (running) this.notifyTaskChange("updated", running);
    try {
      await worker(running ?? { ...task, state: "running" }, controller.signal, {
        releaseSchedulingSlot: () => this.releaseSchedulingSlot(task.id),
      });
      if (controller.signal.aborted) {
        this.markCancelled(task.id);
      } else if (this.get(task.id)?.state === "running") {
        // worker 可能自己把任务取消或置失败了；只有行还在 running 才记成功。
        // failureReason 一并清掉：它可能是上次失败自动重排时留下的，
        // 留到成功行上会让前端在「已完成」下面渲染「任务失败」。
        this.db
          .update(tasks)
          .set({
            state: "succeeded",
            endTime: now(),
            failureReason: null,
            workerOwner: null,
            workerHeartbeatAt: null,
          })
          .where(and(eq(tasks.id, task.id), eq(tasks.workerOwner, this.workerOwner)))
          .run();
        const succeeded = this.get(task.id);
        if (succeeded) this.notifyTaskChange("updated", succeeded);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        this.markCancelled(task.id);
      } else {
        this.failOrRetry(task.id, err);
      }
    } finally {
      const active = this.inFlight.get(task.id);
      if (active?.leaseTimer) clearInterval(active.leaseTimer);
      this.inFlight.delete(task.id);
      this.requestTick();
    }
  }

  /**
   * 心跳续租：把 `workerHeartbeatAt` 推到当前时间，只有「行仍是 running 且 owner 是自己」
   * 才写得动。续租失败（行被别的实例接管，或数据库瞬时故障）时中止 worker——
   * 既不能让 interval 回调抛成未捕获异常，也不能让它无租约地继续跑。
   */
  private refreshTaskLease(id: string, controller: AbortController): void {
    try {
      const updated = this.db
        .update(tasks)
        .set({ workerHeartbeatAt: now() })
        .where(
          and(
            eq(tasks.id, id),
            eq(tasks.state, "running"),
            eq(tasks.workerOwner, this.workerOwner),
          ),
        )
        .run();
      if (updated.changes === 1) return;
    } catch {
      // 数据库瞬时故障必须让 worker 停下来，不能把 interval 回调变成未捕获异常，
      // 也不能让它继续无主地跑。
    }
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("Task execution lease lost", "AbortError"));
    }
  }

  /**
   * 把中止后仍在跑的任务落到 cancelled。已 succeeded 的跳过（worker 可能在被中止前
   * 已经写完了结果），条件里带 owner 校验，防止覆盖别的实例的行。
   */
  private markCancelled(id: string): void {
    const current = this.get(id);
    if (!current || current.state === "succeeded") return;
    this.db
      .update(tasks)
      .set({
        state: "cancelled",
        endTime: now(),
        failureReason: null,
        workerOwner: null,
        workerHeartbeatAt: null,
      })
      .where(and(eq(tasks.id, id), eq(tasks.workerOwner, this.workerOwner)))
      .run();
    const updated = this.get(id);
    if (updated) this.notifyTaskChange("updated", updated);
  }

  /**
   * 失败处理：可重试且还没用完次数就退回 pending（`retryCount` 加一，清掉本次尝试的
   * start/endTime 与租约），否则落 failed 并写 `failureReason`。
   *
   * 已被取消的任务不动——取消是终态。重试判定只看错误对象，不看错误类型。
   */
  private failOrRetry(id: string, error: unknown): void {
    const current = this.get(id);
    if (current?.state === "cancelled") return; // 运行中被取消，保持取消状态
    const retryCount = current?.retryCount ?? 0;
    const maxRetries = current?.maxRetries ?? 0;
    const retryAllowed = taskErrorAllowsRetry(error);
    const reason = taskFailureReason(error, retryAllowed, retryCount, maxRetries);
    if (retryAllowed && retryCount < maxRetries) {
      this.db
        .update(tasks)
        .set({
          state: "pending",
          retryCount: retryCount + 1,
          failureReason: reason,
          startTime: null,
          endTime: null,
          workerOwner: null,
          workerHeartbeatAt: null,
        })
        .where(and(eq(tasks.id, id), eq(tasks.workerOwner, this.workerOwner)))
        .run();
      const updated = this.get(id);
      if (updated) this.notifyTaskChange("updated", updated);
    } else {
      this.db
        .update(tasks)
        .set({
          state: "failed",
          endTime: now(),
          failureReason: reason,
          workerOwner: null,
          workerHeartbeatAt: null,
        })
        .where(and(eq(tasks.id, id), eq(tasks.workerOwner, this.workerOwner)))
        .run();
      const updated = this.get(id);
      if (updated) this.notifyTaskChange("updated", updated);
    }
  }

  /**
   * 通知观察者一次变更。观察者是旁路：它抛错不能回滚已经落库的状态迁移，
   * 也不能拦住其他观察者，所以这里吞掉异常只记日志。
   */
  private notifyTaskChange(type: TaskChangeEventType, task: TaskRow): void {
    try {
      this.options.onTaskChange?.({ type, task });
    } catch (error) {
      // 界面/对账观察者不得回滚持久化与调度；下一次持久化唤醒还会带来同一行。
      console.error("[tasks] task-change observer failed:", error);
    }
  }
}

/** 带重试元信息的错误对象形状：worker 用它表达「这个错能不能重试」。 */
interface RetryAwareTaskError {
  code?: unknown;
  message?: unknown;
  retry?: { retry?: unknown; maxRetries?: unknown; nextAction?: unknown };
}

/**
 * 判定一次失败能否重试：错误对象上带 `retry.retry === true` 才重试，
 * 没带 `retry` 字段的错误一律视为可重试（普通异常按瞬时故障处理）。
 */
function taskErrorAllowsRetry(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("retry" in error)) return true;
  return (error as RetryAwareTaskError).retry?.retry === true;
}

/**
 * 拼写入 `failureReason` 的文本。带 `retry` 元信息的错误会补上 code、重试说明与建议的下一步
 * 动作（`retry.nextAction`）：会继续重试时写下一次的序号 `will retry (retryCount+1/max)`，
 * 不再重试时写 `will not retry (retryCount/max)`。普通错误只留 message。
 */
function taskFailureReason(
  error: unknown,
  retryAllowed: boolean,
  retryCount: number,
  maxRetries: number,
): string {
  const value = error as RetryAwareTaskError;
  const message =
    typeof value?.message === "string"
      ? value.message
      : error instanceof Error
        ? error.message
        : String(error);
  if (!value?.retry) return message;
  const code = typeof value.code === "string" ? value.code : "execution_error";
  const nextAttempt = retryCount + 1;
  const retryText =
    retryAllowed && retryCount < maxRetries
      ? `will retry (${nextAttempt}/${maxRetries})`
      : `will not retry (${retryCount}/${maxRetries})`;
  const nextAction =
    typeof value.retry.nextAction === "string" ? `; next action: ${value.retry.nextAction}` : "";
  return `[${code}] ${message}; ${retryText}${nextAction}`;
}

/** 按字典序比较两个等长的排序键（优先级、公平计数、创建时间）。 */
function lessThan(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/**
 * 把一条输出诊断并入任务行的 `payload.outputDiagnostics[key]`（保留既有诊断与其它 payload 字段）。
 * `tasks` 表只有任务中心一个写者，worker 侧经这里保留运行事实；事务内现读并合并，
 * 避免旧任务快照覆盖已经保存的回执。不改状态列；目标不存在或项目不匹配时不写入。
 */
export function recordTaskOutputDiagnostic(
  db: MuvkaDb,
  task: TaskRow,
  key: string,
  value: unknown,
): void {
  db.transaction((tx) => {
    const current = tx
      .select({ payload: tasks.payload })
      .from(tasks)
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .get();
    if (!current) return;
    const payload = current.payload ?? {};
    const previous =
      payload.outputDiagnostics && typeof payload.outputDiagnostics === "object"
        ? (payload.outputDiagnostics as Record<string, unknown>)
        : {};
    tx.update(tasks)
      .set({ payload: { ...payload, outputDiagnostics: { ...previous, [key]: value } } })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .run();
  });
}

/** 取某个（池，项目）当前的活动数并加一，用于本轮已挑中任务的预估值。 */
function fairnessNext(map: Map<string, number>, pool: string, project: string): number {
  return (map.get(`${pool}\0${project}`) ?? 0) + 1;
}

/**
 * 去重判定：type、model、关联对象与业务 payload 排序 JSON 全等才算「同一件事」。
 * `hostRecovery` / `outputDiagnostics` 是运行事实，双方比较前剔除。
 * `projectId`/`scopeId` 不参与——调用方查询时已按 projectId 限定范围。
 * 只比这四个字段，所以给同类型任务加新字段不会意外改变去重结果。
 */
function equivalentTask(task: TaskRow, input: CreateTaskInput): boolean {
  return (
    task.type === input.type &&
    (task.model ?? null) === (input.model ?? null) &&
    relatedObjectKey(task.relatedObject) === relatedObjectKey(input.relatedObject ?? null) &&
    stableJson(withoutRuntimeMarkers(task.payload)) ===
      stableJson(withoutRuntimeMarkers(input.payload ?? {}))
  );
}

/** 回收标记与输出事实属于运行状态，不改变创建请求是否为同一件事。 */
function withoutRuntimeMarkers(payload: Record<string, unknown> | null): Record<string, unknown> {
  const {
    [HOST_RECOVERY_PAYLOAD_KEY]: _recovery,
    outputDiagnostics: _diagnostics,
    ...rest
  } = payload ?? {};
  return rest;
}

/** 关联对象规范化成 `kind:id`；null 与 undefined 都归一成空串。 */
function relatedObjectKey(value: { kind: string; id: string } | null | undefined): string {
  return value ? `${value.kind}:${value.id}` : "";
}

function resetFailedTask(db: MuvkaDb | DbTransaction, id: string) {
  return db
    .update(tasks)
    .set({
      state: "pending",
      failureReason: null,
      retryCount: sql`${tasks.retryCount} + 1`,
      startTime: null,
      endTime: null,
      workerOwner: null,
      workerHeartbeatAt: null,
    })
    .where(and(eq(tasks.id, id), eq(tasks.state, "failed")))
    .returning()
    .get();
}

/** 键序无关的 JSON 序列化，供 payload 比较使用。 */
function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

/** 递归按键名排序对象键（数组保持原序），让相同内容得到相同序列化结果。 */
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, sortJson(child)]),
  );
}
