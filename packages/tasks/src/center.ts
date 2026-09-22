import { type MarkArtLandDb, and, eq, inArray, isNull, tasks } from "@markartland/db";
import {
  type TaskState,
  type TaskType,
  TaskType as TaskTypeSchema,
  newId,
  now,
} from "@markartland/shared";

export type TaskRow = typeof tasks.$inferSelect;

export interface CreateTaskInput {
  projectId: string;
  /**
   * Scope truth projection (首页会话式生成与项目选择 D-022): the owning creation scope id. Legacy
   * projectId stays the NOT NULL compatibility column; the query truth for
   * creation-home is scopeId. Private-scope tasks pass "".
   */
  scopeId?: string;
  type: TaskType;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  description?: string;
  payload?: Record<string, unknown>;
  maxRetries?: number;
}

export interface CreateTaskResult {
  task: TaskRow;
  reused: boolean;
}

export interface CreateOperationTaskInput extends CreateTaskInput {
  /** Stable production operation identity, persisted in the task payload. */
  operationKey: string;
  /** Attempt is part of task identity; a recovered retry gets a new task row. */
  attempt: number;
}

/**
 * A worker executes one task type. It receives the row and an AbortSignal for
 * cooperative cancellation (long polls/HTTP should pass it through and bail when
 * aborted). Workers report success or throw; the center owns all state
 * transitions, retries, and cancellation.
 */
export interface TaskWorkerControls {
  /**
   * Release provider/global submission capacity while the worker continues
   * tracking an already-accepted remote job. The task remains in flight for
   * cancellation and serial-key protection until the worker settles.
   */
  releaseSchedulingSlot(): void;
}

export type TaskWorker = (
  task: TaskRow,
  signal: AbortSignal,
  controls: TaskWorkerControls,
) => Promise<void>;

export type TaskChangeEventType = "created" | "updated";

export interface TaskChangeEvent {
  type: TaskChangeEventType;
  task: TaskRow;
}

/**
 * Scheduling policy the host app injects so the (pure, db-only) center can make
 * provider-pool decisions without importing the provider registry. Every method
 * is read live each scheduling pass — so concurrency/rate/health changes take
 * effect on the next tick, without a restart and without touching running jobs.
 */
export interface PoolPolicy {
  /** which provider pool a task draws from; null → the shared local pool */
  poolKey(task: TaskRow): string | null;
  /** live concurrency limit for a pool */
  concurrency(poolKey: string): number;
  /** live requests/min for a pool; 0 = unlimited */
  rateLimitPerMin(poolKey: string): number;
  /** health gate; false → hold this pool's jobs (provider down / disabled) */
  healthy(poolKey: string): boolean;
  /** scheduling priority; lower dispatches sooner */
  priority(task: TaskRow): number;
  /** tasks sharing a serial key cannot run at the same time; null = no serialization */
  serialKey(task: TaskRow): string | null;
}

export interface TaskCenterOptions {
  pollMs?: number;
  /** legacy single-pool size; seeds maxConcurrency + local pool when unset */
  concurrency?: number;
  /** overall safety cap across all pools */
  maxConcurrency?: number;
  /** concurrency for the shared local pool (tasks whose poolKey is null) */
  localConcurrency?: number;
  policy?: Partial<PoolPolicy>;
  onTaskChange?: (event: TaskChangeEvent) => void;
}

/** Internal pool id for tasks with no provider pool (export, unresolved, …). */
const LOCAL_POOL = "__local__";
const RATE_WINDOW_MS = 60_000;
const TASK_LEASE_TTL_MS = 30_000;
const TASK_HEARTBEAT_MS = 10_000;

interface InFlight {
  pool: string;
  project: string;
  serialKey: string | null;
  controller: AbortController;
  slotReleased: boolean;
  leaseTimer?: ReturnType<typeof setInterval>;
}

/**
 * Unified task center + centralized scheduler. Every async job is a row here.
 * Each provider is a managed execution pool (concurrency, rate limit, health);
 * the scheduler decides — every tick — which pending jobs may dispatch, honoring
 * per-pool limits, fairness across projects, and task priority. Config is read
 * live, so limit changes apply to NEW dispatches without disturbing running work.
 */
export class TaskCenter {
  private workers = new Map<string, TaskWorker>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickScheduled = false;
  private inFlight = new Map<string, InFlight>();
  /** sliding window of dispatch timestamps per pool, for rate limiting */
  private dispatchLog = new Map<string, number[]>();
  private readonly maxConcurrency: number;
  private readonly localConcurrency: number;
  private readonly policy: PoolPolicy;
  private readonly workerOwner = newId("worker");
  /** When false and no in-flight work, ticks skip the pending-task query. */
  private dirty = true;
  private nextLeaseSweepAt = 0;

  constructor(
    private readonly db: MarkArtLandDb,
    private readonly options: TaskCenterOptions = {},
  ) {
    this.maxConcurrency = options.maxConcurrency ?? options.concurrency ?? 16;
    this.localConcurrency = options.localConcurrency ?? options.concurrency ?? this.maxConcurrency;
    // Defaults make the center behave as one shared local pool when no policy
    // is supplied (preserving the pre-scheduler single-concurrency semantics).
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

  registerWorker(type: TaskType, worker: TaskWorker): void {
    this.workers.set(type, worker);
  }

  create(input: CreateTaskInput): TaskRow {
    const row = this.newTaskRow(input);
    this.db.insert(tasks).values(row).run();
    const task = this.get(row.id) as TaskRow;
    this.notifyTaskChange("created", task);
    this.requestTick();
    return task;
  }

  /**
   * Create a task unless the same unit of work is already pending/running.
   * This is the global duplicate-submission gate shared by every UI surface.
   */
  createOrReuseActive(input: CreateTaskInput): CreateTaskResult {
    // The read and insert must share SQLite's write transaction. A plain
    // SELECT-then-INSERT lets two web requests both observe no active task
    // and enqueue the same provider side effect.
    const result = this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(tasks)
        .where(
          and(eq(tasks.projectId, input.projectId), inArray(tasks.state, ["pending", "running"])),
        )
        .all()
        .find((task) => equivalentTask(task, input));
      if (existing) return { task: existing, reused: true } satisfies CreateTaskResult;

      const row = this.newTaskRow(input);
      tx.insert(tasks).values(row).run();
      const task = tx.select().from(tasks).where(eq(tasks.id, row.id)).get();
      if (!task) throw new Error(`Task insert did not persist: ${row.id}`);
      return { task, reused: false } satisfies CreateTaskResult;
    });
    if (!result.reused) {
      this.notifyTaskChange("created", result.task);
      this.requestTick();
    }
    return result;
  }

  /**
   * Transactional outbox bridge for production operations. Unlike the UI
   * convenience gate above, this searches every task state: a delivered
   * outbox intent must never create a second task after the first task already
   * reached a terminal state. A new attempt gets a new operation key and is
   * therefore a distinct task by construction.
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

  get(id: string): TaskRow | undefined {
    return this.db.select().from(tasks).where(eq(tasks.id, id)).get();
  }

  list(projectId: string, states?: TaskState[]): TaskRow[] {
    const where = states
      ? and(eq(tasks.projectId, projectId), inArray(tasks.state, states))
      : eq(tasks.projectId, projectId);
    return this.db.select().from(tasks).where(where).all();
  }

  /** Re-queue a failed task (the retry entry in the task center UI). */
  retry(id: string): TaskRow | undefined {
    const task = this.get(id);
    if (!task || task.state !== "failed") return task;
    this.db
      .update(tasks)
      // startTime/endTime describe the ATTEMPT, not the row: leaving the failed
      // attempt's endTime in place gives the re-queued task an endTime that
      // precedes the startTime run() is about to write.
      .set({
        state: "pending",
        failureReason: null,
        retryCount: task.retryCount + 1,
        startTime: null,
        endTime: null,
        workerOwner: null,
        workerHeartbeatAt: null,
      })
      .where(eq(tasks.id, id))
      .run();
    const updated = this.get(id);
    if (updated) this.notifyTaskChange("updated", updated);
    this.requestTick();
    return updated;
  }

  /**
   * Cancel a task. Queued → cancelled immediately (never dispatched). Running →
   * its worker's AbortSignal fires; the pool slot frees when the worker returns.
   */
  cancel(id: string): void {
    const task = this.get(id);
    if (!task || task.state === "succeeded" || task.state === "cancelled") return;
    this.db
      .update(tasks)
      .set({ state: "cancelled", endTime: now(), workerOwner: null, workerHeartbeatAt: null })
      .where(eq(tasks.id, id))
      .run();
    const updated = this.get(id);
    if (updated) this.notifyTaskChange("updated", updated);
    const running = this.inFlight.get(id);
    running?.controller.abort();
    this.releaseSchedulingSlot(id);
  }

  /** Cancel every unfinished task in one project (pending + running only). */
  cancelAll(projectId: string): { cancelled: number } {
    const unfinished = this.list(projectId, ["pending", "running"]);
    for (const task of unfinished) this.cancel(task.id);
    return { cancelled: unfinished.length };
  }

  /**
   * Remove a settled task row from the queue history (the queue delete entry).
   * Never deletes a pending/running task: its result (or its failure record) is
   * still owned by a worker. Returns whether a row was deleted.
   */
  remove(id: string, projectId: string): boolean {
    const task = this.get(id);
    if (!task || task.projectId !== projectId) return false;
    if (task.state === "pending" || task.state === "running") return false;
    this.db.delete(tasks).where(eq(tasks.id, id)).run();
    return true;
  }

  start(): void {
    if (this.timer) return;
    // A process restart is not enough evidence that another worker died: a
    // second app instance may still own a live task. Reclaim only leases whose
    // heartbeat is absent or older than the bounded execution lease.
    this.cancelPersistedUnfinished();
    this.timer = setInterval(() => this.safeTick(), this.options.pollMs ?? 1000);
    this.requestTick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private cancelPersistedUnfinished(): void {
    const timestamp = Date.now();
    const staleBefore = timestamp - TASK_LEASE_TTL_MS;
    const stale = this.db
      .select({
        id: tasks.id,
        workerOwner: tasks.workerOwner,
        workerHeartbeatAt: tasks.workerHeartbeatAt,
      })
      .from(tasks)
      // Queued work is durable and safe to resume after a process restart.
      // Only a running row represents an execution that may have lost its
      // owner while an external provider job was still in flight.
      .where(eq(tasks.state, "running"))
      .all()
      .filter(
        (t) =>
          !this.inFlight.has(t.id) &&
          (!t.workerOwner || !t.workerHeartbeatAt || t.workerHeartbeatAt < staleBefore),
      );
    for (const task of stale) {
      const updated = this.db
        .update(tasks)
        .set({ state: "cancelled", endTime: now(), workerOwner: null, workerHeartbeatAt: null })
        // A competing worker can renew or claim this row after the read.
        // Only the exact observed lease may be reclaimed.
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

  private poolOf(task: TaskRow): string {
    return this.policy.poolKey(task) ?? LOCAL_POOL;
  }
  private limitFor(pool: string): number {
    return pool === LOCAL_POOL ? this.localConcurrency : this.policy.concurrency(pool);
  }
  private rpmFor(pool: string): number {
    return pool === LOCAL_POOL ? 0 : this.policy.rateLimitPerMin(pool);
  }
  private healthyFor(pool: string): boolean {
    return pool === LOCAL_POOL ? true : this.policy.healthy(pool);
  }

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
   * Fire-and-forget scheduling pass. tick() is async and is invoked from
   * timers/microtasks with no awaiter, so a rejection (e.g. a transient DB
   * error while reading pending tasks) would otherwise surface as an unhandled
   * rejection and crash the process (Node >= 15). Log and retry next poll.
   */
  private safeTick(): void {
    this.tick().catch((error) => {
      console.error("[task-center] scheduling pass failed:", error);
    });
  }

  private releaseSchedulingSlot(id: string): void {
    const running = this.inFlight.get(id);
    if (!running || running.slotReleased) return;
    running.slotReleased = true;
    this.requestTick();
  }

  /** Dispatches in this pool within the trailing rate window (prunes as it reads). */
  private recentDispatchCount(pool: string): number {
    const cutoff = Date.now() - RATE_WINDOW_MS;
    const log = (this.dispatchLog.get(pool) ?? []).filter((ts) => ts >= cutoff);
    this.dispatchLog.set(pool, log);
    return log.length;
  }

  /**
   * One scheduling pass. Greedily selects dispatchable pending tasks honoring,
   * per pool: concurrency, rate limit, health; and across the system: a global
   * cap, task priority, and fairness (a project already using a pool's workers
   * yields to one that isn't, so no project monopolizes a provider).
   */
  async tick(): Promise<void> {
    // Fresh leases survive a quick restart, but must still expire while this
    // instance is idle or its submission slots are full.
    if (Date.now() >= this.nextLeaseSweepAt) this.cancelPersistedUnfinished();
    // Fast path: nothing changed since last tick and no in-flight work.
    if (!this.dirty && this.inFlight.size === 0) return;

    let freeGlobal =
      this.maxConcurrency -
      [...this.inFlight.values()].filter((running) => !running.slotReleased).length;
    if (freeGlobal <= 0) return;

    // Live active counts, per pool and per (pool, project).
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
      this.dirty = false; // no pending work — safe to skip future timer ticks
      return;
    }

    // Projected counters include picks made earlier in THIS tick, so fairness
    // and limits hold within a single pass (not just across passes).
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
        if (serialKey && (activeSerial.has(serialKey) || serialThisTick.has(serialKey))) continue;
        const rpm = this.rpmFor(pool);
        if (
          rpm > 0 &&
          this.recentDispatchCount(pool) + (dispatchedThisTick.get(pool) ?? 0) >= rpm
        ) {
          continue;
        }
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

      if (!best) break; // nothing dispatchable right now (limits/health/rate)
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

  private recordDispatch(pool: string): void {
    if (pool === LOCAL_POOL) return;
    const log = this.dispatchLog.get(pool) ?? [];
    log.push(Date.now());
    this.dispatchLog.set(pool, log);
  }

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
      // A second process may have selected the same pending row before this
      // worker reached the database. The state predicate makes the claim
      // atomic; a lost claim must never execute the provider side effect.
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
        // Worker may have cancelled/failed the task itself; only finish if still running.
        this.db
          .update(tasks)
          .set({ state: "succeeded", endTime: now(), workerOwner: null, workerHeartbeatAt: null })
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
      // A transient DB failure must stop the worker rather than letting an
      // interval callback become an unhandled exception or run ownerless.
    }
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("Task execution lease lost", "AbortError"));
    }
  }

  private markCancelled(id: string): void {
    const current = this.get(id);
    if (!current || current.state === "succeeded") return;
    this.db
      .update(tasks)
      .set({ state: "cancelled", endTime: now(), workerOwner: null, workerHeartbeatAt: null })
      .where(and(eq(tasks.id, id), eq(tasks.workerOwner, this.workerOwner)))
      .run();
    const updated = this.get(id);
    if (updated) this.notifyTaskChange("updated", updated);
  }

  private failOrRetry(id: string, error: unknown): void {
    const current = this.get(id);
    if (current?.state === "cancelled") return; // cancelled mid-run; leave it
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

  private notifyTaskChange(type: TaskChangeEventType, task: TaskRow): void {
    try {
      this.options.onTaskChange?.({ type, task });
    } catch (error) {
      // Persistence and scheduling must not be rolled back by a UI/reconcile
      // observer. The next durable wake-up will deliver the same row again.
      console.error("[tasks] task-change observer failed:", error);
    }
  }
}

interface RetryAwareTaskError {
  code?: unknown;
  message?: unknown;
  retry?: { retry?: unknown; maxRetries?: unknown; nextAction?: unknown };
}

function taskErrorAllowsRetry(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("retry" in error)) return true;
  return (error as RetryAwareTaskError).retry?.retry === true;
}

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

/** Lexicographic compare of two equal-length numeric rank tuples. */
function lessThan(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

function fairnessNext(map: Map<string, number>, pool: string, project: string): number {
  return (map.get(`${pool}\0${project}`) ?? 0) + 1;
}

function equivalentTask(task: TaskRow, input: CreateTaskInput): boolean {
  return (
    task.type === input.type &&
    (task.model ?? null) === (input.model ?? null) &&
    relatedObjectKey(task.relatedObject) === relatedObjectKey(input.relatedObject ?? null) &&
    stableJson(task.payload ?? {}) === stableJson(input.payload ?? {})
  );
}

function relatedObjectKey(value: { kind: string; id: string } | null | undefined): string {
  return value ? `${value.kind}:${value.id}` : "";
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, sortJson(child)]),
  );
}
