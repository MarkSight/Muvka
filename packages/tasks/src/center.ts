import { type MarkArtLandDb, tasks } from "@markartland/db";
import { type TaskState, type TaskType, newId, now } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";

export type TaskRow = typeof tasks.$inferSelect;

export interface CreateTaskInput {
  projectId: string;
  type: TaskType;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  description?: string;
  payload?: Record<string, unknown>;
  maxRetries?: number;
}

/**
 * A worker executes one task type. Workers receive the row and report
 * success or throw; the center owns all state transitions and retry logic.
 */
export type TaskWorker = (task: TaskRow) => Promise<void>;

/**
 * Unified task center. Every async job — extraction, image/video/TTS
 * generation, voice binding, export — is a row here, executed by registered
 * workers on a polling loop with bounded concurrency and retries.
 */
export class TaskCenter {
  private workers = new Map<string, TaskWorker>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = new Set<string>();

  constructor(
    private readonly db: MarkArtLandDb,
    private readonly options: { pollMs?: number; concurrency?: number } = {},
  ) {}

  registerWorker(type: TaskType, worker: TaskWorker): void {
    this.workers.set(type, worker);
  }

  create(input: CreateTaskInput): TaskRow {
    const row: typeof tasks.$inferInsert = {
      id: newId("tsk"),
      projectId: input.projectId,
      type: input.type,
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
      createdAt: now(),
    };
    this.db.insert(tasks).values(row).run();
    return this.get(row.id) as TaskRow;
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
      .set({ state: "pending", failureReason: null, retryCount: task.retryCount + 1 })
      .where(eq(tasks.id, id))
      .run();
    return this.get(id);
  }

  cancel(id: string): void {
    const task = this.get(id);
    if (!task || task.state === "succeeded") return;
    this.db.update(tasks).set({ state: "cancelled", endTime: now() }).where(eq(tasks.id, id)).run();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.options.pollMs ?? 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One scheduling pass — exposed for tests and manual pumping. */
  async tick(): Promise<void> {
    const concurrency = this.options.concurrency ?? 3;
    const free = concurrency - this.inFlight.size;
    if (free <= 0) return;

    // Filter BEFORE taking the concurrency slice — otherwise pending tasks
    // with no registered worker would permanently occupy the slice and starve
    // runnable tasks behind them.
    const pending = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.state, "pending"))
      .all()
      .filter((t) => !this.inFlight.has(t.id) && this.workers.has(t.type))
      .slice(0, free);

    await Promise.all(pending.map((t) => this.run(t)));
  }

  private async run(task: TaskRow): Promise<void> {
    const worker = this.workers.get(task.type);
    if (!worker) return;
    this.inFlight.add(task.id);
    this.db
      .update(tasks)
      .set({ state: "running", startTime: now() })
      .where(eq(tasks.id, task.id))
      .run();
    try {
      await worker({ ...task, state: "running" });
      // Worker may have cancelled/failed the task itself; only finish if still running.
      if (this.get(task.id)?.state === "running") {
        this.db
          .update(tasks)
          .set({ state: "succeeded", endTime: now() })
          .where(eq(tasks.id, task.id))
          .run();
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const current = this.get(task.id);
      const retryCount = current?.retryCount ?? 0;
      const maxRetries = current?.maxRetries ?? 0;
      if (retryCount < maxRetries) {
        this.db
          .update(tasks)
          .set({ state: "pending", retryCount: retryCount + 1, failureReason: reason })
          .where(eq(tasks.id, task.id))
          .run();
      } else {
        this.db
          .update(tasks)
          .set({ state: "failed", endTime: now(), failureReason: reason })
          .where(eq(tasks.id, task.id))
          .run();
      }
    } finally {
      this.inFlight.delete(task.id);
    }
  }
}
