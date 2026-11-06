/**
 * `TaskCenter` 调度与状态机的回归测试。
 *
 * 数据源是内存 SQLite：每例 `makeDb()` 建库并跑一次真实 migration（`packages/db/drizzle`），
 * 断言的是 `tasks` 表里的行状态而不是 mock。时间控制分两种：等派发片段落定用 `flush()`
 * 宏任务（调度本身由 `requestTick` 的微任务驱动），要跨过 30 秒租约窗口时改用
 * `vi.useFakeTimers()` 配 `advanceTimersByTimeAsync`。
 * 守护的契约：状态列只有一个写者（worker 只执行、不写状态）；serial key 相同的任务不得并行；
 * 失主的 running 行只在心跳超期后回收，进程重启本身不是依据；注册了未实现 worker 的类型
 * 不得占住并发额度。
 * 回归来源：非法任务类型 docs/fixlog/20260623-agent生成任务类型错误.md；
 * 租约回收 docs/fixlog/2026-09-21-eight-fixes.md（F7）。
 */
import { join } from "node:path";
import { createDb, eq, runMigrations, tasks } from "@muvka/db";
import {
  HOST_RECOVERY_MAX_ATTEMPTS,
  HOST_RESUMABLE_TASK_TYPES,
  TaskType,
  now,
  readHostRecoveryMarker,
} from "@muvka/shared";
import { describe, expect, it, vi } from "vitest";
import {
  type PoolPolicy,
  TaskCenter,
  type TaskRow,
  recordTaskOutputDiagnostic,
} from "../center.js";

/** 建内存库并跑真实 migration；每个用例一份，互不干扰。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "db", "drizzle"));
  return db;
}

/** 等已排队的微任务与本轮 tick 的同步派发片段落定（宏任务排在微任务之后）。 */
const flush = () => new Promise((r) => setTimeout(r, 0));

/** 把任务按住在 running 的 worker：不放行对应 gate 就永远不返回。 */
function gatedWorker(gates: Map<string, () => void>) {
  return (task: TaskRow) => new Promise<void>((resolve) => gates.set(task.id, resolve));
}

/** 按状态汇总条数：断言整体分布时顺带暴露被删掉的行（`missing`）。 */
function stateCounts(center: TaskCenter, ids: string[]) {
  const c: Record<string, number> = {};
  for (const id of ids) {
    const s = center.get(id)?.state ?? "missing";
    c[s] = (c[s] ?? 0) + 1;
  }
  return c;
}

describe("TaskCenter", () => {
  it("creates, runs, and completes tasks", async () => {
    const center = new TaskCenter(makeDb());
    const seen: string[] = [];
    center.registerWorker("video_generation", async (task) => {
      seen.push(task.id);
    });

    const task = center.create({
      projectId: "p1",
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "trk_1" },
      model: "wan-2-6-i2v",
      description: "Generate shot 12",
    });
    expect(task.state).toBe("pending");

    await center.tick();
    const done = center.get(task.id);
    expect(seen).toEqual([task.id]);
    expect(done?.state).toBe("succeeded");
    expect(done?.startTime).not.toBeNull();
    expect(done?.endTime).not.toBeNull();
  });

  it("regression: persistence rejects unsupported task types before they can wait forever (20260623-agent生成任务类型错误.md)", () => {
    const center = new TaskCenter(makeDb());

    expect(() =>
      center.create({
        projectId: "p1",
        type: "image" as "derived_asset_generation",
        relatedObject: { kind: "derived_asset", id: "drv_1" },
        description: "生成衍生资产：白色无菌室·送餐口视角",
      }),
    ).toThrow();
    expect(center.list("p1")).toEqual([]);
  });

  it("notifies when task state changes after worker completion", async () => {
    const events: { type: string; task: TaskRow }[] = [];
    const center = new TaskCenter(makeDb(), {
      onTaskChange: (event) => events.push(event),
    });
    center.registerWorker("chapter_writing", async () => {});

    const task = center.create({
      projectId: "p1",
      type: "chapter_writing",
      relatedObject: { kind: "chapter", id: "chp_1" },
    });

    await center.tick();

    expect(events.map((event) => [event.type, event.task.state])).toEqual([
      ["created", "pending"],
      ["updated", "running"],
      ["updated", "succeeded"],
    ]);
    expect(events.at(-1)?.task.id).toBe(task.id);
  });

  it("retries up to maxRetries then fails with the reason", async () => {
    const center = new TaskCenter(makeDb());
    let attempts = 0;
    center.registerWorker("asset_image_generation", async () => {
      attempts++;
      throw new Error("provider exploded");
    });

    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      maxRetries: 1,
    });

    await center.tick(); // 第 1 次尝试 → 退回 pending
    expect(center.get(task.id)?.state).toBe("pending");
    await center.tick(); // 第 2 次尝试 → failed
    const failed = center.get(task.id);
    expect(attempts).toBe(2);
    expect(failed?.state).toBe("failed");
    expect(failed?.failureReason).toBe("provider exploded");

    // 手工重试重新排队
    const retried = center.retry(task.id);
    expect(retried?.state).toBe("pending");
  });

  // 回归：docs/fixlog/2026-10-05-task-failure-reason-residue.md
  // 自动重试成功后，成功分支曾不清上次失败写下的 failureReason，
  // 前端按「failureReason 非空就渲染失败详情」在「已完成」卡片下显示「任务失败」。
  it("regression: 自动重试成功后清掉上次失败留下的 failureReason（2026-10-05-task-failure-reason-residue）", async () => {
    const center = new TaskCenter(makeDb());
    let attempts = 0;
    center.registerWorker("asset_image_generation", async () => {
      attempts++;
      if (attempts === 1) throw new Error("provider exploded");
    });

    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
    });

    await center.tick(); // 第 1 次尝试失败 → 可重试，退回 pending 并记下原因
    const requeued = center.get(task.id);
    expect(requeued?.state).toBe("pending");
    expect(requeued?.failureReason).toBe("provider exploded");

    await center.tick(); // 第 2 次尝试成功 → 终态不得残留旧失败原因
    const succeeded = center.get(task.id);
    expect(attempts).toBe(2);
    expect(succeeded?.state).toBe("succeeded");
    expect(succeeded?.failureReason).toBeNull();
  });

  // 同源回归：取消路径（排队中取消走 cancel，运行中取消走 markCancelled）也要清掉残留。
  it("regression: 取消清掉重排期间留下的 failureReason（2026-10-05-task-failure-reason-residue）", async () => {
    // 排队中被取消：cancel 直接落终态。
    {
      const center = new TaskCenter(makeDb());
      center.registerWorker("asset_image_generation", async () => {
        throw new Error("provider exploded");
      });
      const task = center.create({ projectId: "p1", type: "asset_image_generation" });

      await center.tick(); // 失败 → 退回 pending，原因已写
      expect(center.get(task.id)?.failureReason).toBe("provider exploded");

      center.cancel(task.id);
      const cancelled = center.get(task.id);
      expect(cancelled?.state).toBe("cancelled");
      expect(cancelled?.failureReason).toBeNull();
    }

    // 运行中被取消：worker 放行后由 markCancelled 收尾。
    {
      const center = new TaskCenter(makeDb());
      const gates = new Map<string, () => void>();
      let attempts = 0;
      center.registerWorker("asset_image_generation", async (running) => {
        attempts++;
        if (attempts === 1) throw new Error("provider exploded");
        return new Promise<void>((resolve) => gates.set(running.id, resolve));
      });
      const task = center.create({ projectId: "p1", type: "asset_image_generation" });

      await center.tick(); // 第 1 次失败 → 退回 pending
      void center.tick(); // 第 2 次运行，按住不放
      await flush();
      expect(center.get(task.id)?.state).toBe("running");

      center.cancel(task.id); // 先写 cancelled，再中止 worker
      gates.get(task.id)?.(); // 放行 worker，让 run() 走 markCancelled
      await flush();
      const cancelled = center.get(task.id);
      expect(cancelled?.state).toBe("cancelled");
      expect(cancelled?.failureReason).toBeNull();
    }
  });

  it("does not restart a whole task when the execution error forbids retry", async () => {
    const center = new TaskCenter(makeDb());
    let attempts = 0;
    center.registerWorker("asset_extraction", async () => {
      attempts++;
      throw Object.assign(new Error("structured output reached its limit"), {
        code: "output_limit",
        retry: { retry: false, maxRetries: 0, nextAction: "split_input" },
      });
    });

    const task = center.create({
      projectId: "p1",
      type: "asset_extraction",
      maxRetries: 2,
    });

    await center.tick();

    expect(attempts).toBe(1);
    expect(center.get(task.id)?.state).toBe("failed");
    expect(center.get(task.id)?.failureReason).toContain("[output_limit]");
    expect(center.get(task.id)?.failureReason).toContain("will not retry");
  });

  it("does not let unregistered-type tasks starve runnable ones", async () => {
    const center = new TaskCenter(makeDb(), { concurrency: 2 });
    const seen: string[] = [];
    center.registerWorker("export", async (task) => {
      seen.push(task.id);
    });

    // 三个没有 worker 的任务排在可执行任务之前：旧实现里它们会占满并发额度，
    // 把后面的任务永远堵住。
    center.create({ projectId: "p1", type: "video_generation" });
    center.create({ projectId: "p1", type: "video_generation" });
    center.create({ projectId: "p1", type: "video_generation" });
    const runnable = center.create({ projectId: "p1", type: "export" });

    await center.tick();
    expect(seen).toEqual([runnable.id]);
    expect(center.get(runnable.id)?.state).toBe("succeeded");
  });

  it("lists by project and state, and cancels", async () => {
    const center = new TaskCenter(makeDb());
    const a = center.create({ projectId: "p1", type: "export" });
    center.create({ projectId: "p2", type: "export" });

    expect(center.list("p1")).toHaveLength(1);
    center.cancel(a.id);
    expect(center.get(a.id)?.state).toBe("cancelled");
    expect(center.list("p1", ["cancelled"])).toHaveLength(1);
  });

  it("removes only settled tasks and only within the owning project", async () => {
    const center = new TaskCenter(makeDb());
    center.registerWorker("export", () => {
      throw new Error("boom");
    });
    const gates = new Map<string, () => void>();
    center.registerWorker("chapter_writing", gatedWorker(gates));
    const failed = center.create({ projectId: "p1", type: "export", maxRetries: 0 });
    const running = center.create({ projectId: "p1", type: "chapter_writing" });

    center.tick();
    await flush();
    expect(center.get(failed.id)?.state).toBe("failed");
    expect(center.get(running.id)?.state).toBe("running");

    // 未结束的任务、以及不属于本项目的行，都删不掉。
    expect(center.remove(running.id, "p1")).toBe(false);
    expect(center.remove(failed.id, "p2")).toBe(false);
    expect(center.get(failed.id)).toBeDefined();

    expect(center.remove(failed.id, "p1")).toBe(true);
    expect(center.get(failed.id)).toBeUndefined();
    expect(center.list("p1").some((t) => t.id === failed.id)).toBe(false);

    gates.get(running.id)?.();
  });

  it("reuses an active equivalent task instead of creating a duplicate", () => {
    const center = new TaskCenter(makeDb());
    const first = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: "asset_1" },
      model: "image-model-a",
      description: "Generate asset 1",
    });

    const second = center.createOrReuseActive({
      projectId: "p1",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: "asset_1" },
      model: "image-model-a",
      description: "Generate asset 1 again",
    });

    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.id);
    expect(center.list("p1")).toHaveLength(1);
  });

  it("creates a new equivalent task after the prior one is no longer active", () => {
    const center = new TaskCenter(makeDb());
    const first = center.create({
      projectId: "p1",
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: "sb_1" },
      model: "image-model-a",
    });
    center.cancel(first.id);

    const second = center.createOrReuseActive({
      projectId: "p1",
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: "sb_1" },
      model: "image-model-a",
    });

    expect(second.reused).toBe(false);
    expect(second.task.id).not.toBe(first.id);
    expect(center.list("p1")).toHaveLength(2);
  });

  it("does not reuse when model, related object, or payload differs", () => {
    const center = new TaskCenter(makeDb());
    center.create({
      projectId: "p1",
      type: "chapter_outline_generation",
      relatedObject: { kind: "novel", id: "novel_1" },
      model: "text-model-a",
      payload: { append: false, count: 12 },
    });

    expect(
      center.createOrReuseActive({
        projectId: "p1",
        type: "chapter_outline_generation",
        relatedObject: { kind: "novel", id: "novel_1" },
        model: "text-model-b",
        payload: { append: false, count: 12 },
      }).reused,
    ).toBe(false);
    expect(
      center.createOrReuseActive({
        projectId: "p1",
        type: "chapter_outline_generation",
        relatedObject: { kind: "novel", id: "novel_2" },
        model: "text-model-a",
        payload: { append: false, count: 12 },
      }).reused,
    ).toBe(false);
    expect(
      center.createOrReuseActive({
        projectId: "p1",
        type: "chapter_outline_generation",
        relatedObject: { kind: "novel", id: "novel_1" },
        model: "text-model-a",
        payload: { append: true, count: 12 },
      }).reused,
    ).toBe(false);

    expect(center.list("p1")).toHaveLength(4);
  });

  it("deduplicates production operation tasks across centers and terminal states", () => {
    const db = makeDb();
    const firstCenter = new TaskCenter(db);
    const secondCenter = new TaskCenter(db);
    const input = {
      projectId: "p1",
      type: "production_operation" as const,
      operationKey: "run_1::1::generate_media::group_1::hash_1",
      attempt: 1,
      relatedObject: { kind: "production_operation", id: "operation_1" },
      payload: { runId: "run_1", attempt: 1 },
    };

    const first = firstCenter.createOrReuseByOperation(input);
    const concurrent = secondCenter.createOrReuseByOperation(input);
    expect(first.reused).toBe(false);
    expect(concurrent).toMatchObject({ reused: true, task: { id: first.task.id } });

    db.update(tasks)
      .set({ state: "succeeded", endTime: now() })
      .where(eq(tasks.id, first.task.id))
      .run();
    const terminalReplay = secondCenter.createOrReuseByOperation(input);
    expect(terminalReplay).toMatchObject({
      reused: true,
      task: { id: first.task.id, state: "succeeded" },
    });

    const nextAttempt = secondCenter.createOrReuseByOperation({
      ...input,
      operationKey: `${input.operationKey}::attempt2`,
      attempt: 2,
      payload: { ...input.payload, attempt: 2 },
    });
    expect(nextAttempt.reused).toBe(false);
    expect(firstCenter.list("p1")).toHaveLength(2);
  });

  it("isolates task-change observer failures from persistence", () => {
    const center = new TaskCenter(makeDb(), {
      onTaskChange: () => {
        throw new Error("observer failed");
      },
    });
    expect(() => center.create({ projectId: "p1", type: "export" })).not.toThrow();
    expect(center.list("p1")).toHaveLength(1);
  });

  it("cancels all unfinished tasks in one project only", async () => {
    const db = makeDb();
    const center = new TaskCenter(db);

    const running = center.create({ projectId: "p1", type: "export" });
    const pending = center.create({ projectId: "p1", type: "export" });
    const failed = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      maxRetries: 0,
    });
    const succeeded = center.create({ projectId: "p1", type: "voice_binding" });
    const cancelled = center.create({ projectId: "p1", type: "video_generation" });
    const otherProject = center.create({ projectId: "p2", type: "export" });

    db.update(tasks)
      .set({ state: "running", startTime: now() })
      .where(eq(tasks.id, running.id))
      .run();
    db.update(tasks)
      .set({ state: "failed", failureReason: "no provider" })
      .where(eq(tasks.id, failed.id))
      .run();
    db.update(tasks)
      .set({ state: "succeeded", endTime: now() })
      .where(eq(tasks.id, succeeded.id))
      .run();
    db.update(tasks)
      .set({ state: "cancelled", endTime: now() })
      .where(eq(tasks.id, cancelled.id))
      .run();

    const result = center.cancelAll("p1");

    expect(result.cancelled).toBe(2);
    expect(center.get(running.id)?.state).toBe("cancelled");
    expect(center.get(pending.id)?.state).toBe("cancelled");
    expect(center.get(failed.id)?.state).toBe("failed");
    expect(center.get(succeeded.id)?.state).toBe("succeeded");
    expect(center.get(cancelled.id)?.state).toBe("cancelled");
    expect(center.get(otherProject.id)?.state).toBe("pending");
  });

  // 回归前置：docs/fixlog/2026-09-21-eight-fixes.md（F7：短期重启漏过租约回收）
  it("regression: purge 提交删行后按项目中止内存 worker（2026-09-30-audit-purge）", async () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const signals = new Map<string, AbortSignal>();
    const gates = new Map<string, () => void>();
    center.registerWorker("export", (task, signal) => {
      signals.set(task.id, signal);
      return new Promise<void>((resolve) => gates.set(task.id, resolve));
    });
    const first = center.create({ projectId: "p1", type: "export" });
    const other = center.create({ projectId: "p2", type: "export" });
    const running = center.tick();
    await flush();
    expect(signals.size).toBe(2);
    db.delete(tasks).where(eq(tasks.projectId, "p1")).run();
    expect(center.cancelAll("p1").cancelled).toBe(1);
    expect(signals.get(first.id)?.aborted).toBe(true);
    expect(signals.get(other.id)?.aborted).toBe(false);
    for (const resolve of gates.values()) resolve();
    await running;
  });

  it("运行期空闲轮询只按 TTL 回收过期租约，并保留持续续租的其他 owner 任务", async () => {
    vi.useFakeTimers();
    const db = makeDb();
    const events: TaskRow[] = [];
    const center = new TaskCenter(db, {
      onTaskChange: ({ task }) => events.push(task),
    });
    // 启动时会立即回收他 owner 的 running 行（T-E04-F01-019），所以这两行在 start() 之后才出现，
    // 用来验证运行期扫描仍只认 TTL
    center.start();
    const orphan = center.create({ projectId: "p1", type: "export" });
    const live = center.create({ projectId: "p2", type: "export" });
    for (const task of [orphan, live]) {
      db.update(tasks)
        .set({ state: "running", workerOwner: task.id, workerHeartbeatAt: now() })
        .where(eq(tasks.id, task.id))
        .run();
    }
    const heartbeat = setInterval(() => {
      db.update(tasks).set({ workerHeartbeatAt: now() }).where(eq(tasks.id, live.id)).run();
    }, 5_000);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(center.get(orphan.id)?.state).toBe("running");
      await vi.advanceTimersByTimeAsync(21_000);
      expect(center.get(orphan.id)).toMatchObject({
        state: "cancelled",
        workerOwner: null,
        workerHeartbeatAt: null,
      });
      expect(center.get(orphan.id)?.endTime).not.toBeNull();
      expect(center.get(live.id)?.state).toBe("running");
      expect(
        events.filter((task) => task.id === orphan.id && task.state === "cancelled"),
      ).toHaveLength(1);
      center.registerWorker("export", async () => {});
      const replacement = center.createOrReuseActive({ projectId: "p1", type: "export" });
      expect(replacement.reused).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(center.get(replacement.task.id)?.state).toBe("succeeded");
    } finally {
      center.stop();
      clearInterval(heartbeat);
      db.$client.close();
      vi.useRealTimers();
    }
  });

  it.each(["heartbeat", "owner"] as const)(
    "回收读取后租约 %s 改变时，不取消任务也不发送伪更新事件",
    (changed) => {
      const db = makeDb();
      const events: TaskRow[] = [];
      const center = new TaskCenter(db, {
        onTaskChange: ({ task }) => events.push(task),
      });
      const task = center.create({ projectId: "p1", type: "export" });
      db.update(tasks)
        .set({ state: "running", workerOwner: "other-worker", workerHeartbeatAt: now() - 60_000 })
        .where(eq(tasks.id, task.id))
        .run();
      events.length = 0;
      const update = db.update.bind(db);
      const race = vi.spyOn(db, "update").mockImplementationOnce((table) => {
        update(tasks)
          .set(
            changed === "heartbeat" ? { workerHeartbeatAt: now() } : { workerOwner: "new-owner" },
          )
          .where(eq(tasks.id, task.id))
          .run();
        return update(table);
      });
      try {
        center.start();
        expect(center.get(task.id)?.state).toBe("running");
        expect(events).toEqual([]);
      } finally {
        center.stop();
        race.mockRestore();
        db.$client.close();
      }
    },
  );

  it("start() 立即回收他 owner 的 running 行（心跳新鲜也回收），不动 pending 行", () => {
    const db = makeDb();
    const events: TaskRow[] = [];
    const center = new TaskCenter(db, { onTaskChange: ({ task }) => events.push(task) });
    const freshForeign = center.create({ projectId: "p1", type: "export" });
    const staleForeign = center.create({ projectId: "p1", type: "export" });
    const noOwner = center.create({ projectId: "p1", type: "export" });
    const queued = center.create({ projectId: "p1", type: "export" });

    db.update(tasks)
      .set({ state: "running", workerOwner: "worker-prev", workerHeartbeatAt: now() })
      .where(eq(tasks.id, freshForeign.id))
      .run();
    db.update(tasks)
      .set({ state: "running", workerOwner: "worker-dead", workerHeartbeatAt: now() - 60_000 })
      .where(eq(tasks.id, staleForeign.id))
      .run();
    db.update(tasks)
      .set({ state: "running", workerOwner: null, workerHeartbeatAt: null })
      .where(eq(tasks.id, noOwner.id))
      .run();
    events.length = 0;

    center.start();
    center.stop();

    for (const task of [freshForeign, staleForeign, noOwner]) {
      expect(center.get(task.id)).toMatchObject({
        state: "cancelled",
        workerOwner: null,
        workerHeartbeatAt: null,
      });
      expect(
        events.filter((event) => event.id === task.id && event.state === "cancelled"),
      ).toHaveLength(1);
    }
    expect(center.get(queued.id)?.state).toBe("pending");
  });

  describe("D-214 重启 / 租约回收的续跑", () => {
    /** 造一行已 running 的任务，模拟上一个进程（或 HMR 前的实例）留下的执行。 */
    function runningRow(
      center: TaskCenter,
      db: ReturnType<typeof makeDb>,
      type: TaskType,
      lease: { owner: string | null; heartbeatAt: number | null },
    ) {
      const task = center.create({
        projectId: "p1",
        type,
        relatedObject: { kind: "video_track", id: "trk-1" },
        model: "m1",
        payload: { shot: 3, billingReference: "bill-1" },
      });
      db.update(tasks)
        .set({
          state: "running",
          startTime: now(),
          workerOwner: lease.owner,
          workerHeartbeatAt: lease.heartbeatAt,
        })
        .where(eq(tasks.id, task.id))
        .run();
      return task;
    }

    it("start() 把他 owner 的 running video_generation 退回 pending 并保留全部信息，不发 cancelled", () => {
      const db = makeDb();
      const events: TaskRow[] = [];
      const center = new TaskCenter(db, { onTaskChange: ({ task }) => events.push(task) });
      const task = runningRow(center, db, "video_generation", {
        owner: "worker-prev",
        heartbeatAt: now(),
      });
      db.update(tasks).set({ retryCount: 1 }).where(eq(tasks.id, task.id)).run();
      events.length = 0;

      center.start();
      center.stop();

      const row = center.get(task.id);
      expect(row).toMatchObject({
        state: "pending",
        retryCount: 1,
        workerOwner: null,
        workerHeartbeatAt: null,
        endTime: null,
        relatedObject: { kind: "video_track", id: "trk-1" },
        model: "m1",
      });
      expect(row?.payload).toMatchObject({ shot: 3, billingReference: "bill-1" });
      expect(readHostRecoveryMarker(row?.payload)).toMatchObject({ count: 1, reason: "restart" });
      expect(events.some((event) => event.id === task.id && event.state === "cancelled")).toBe(
        false,
      );
      expect(
        events.filter((event) => event.id === task.id && event.state === "pending"),
      ).toHaveLength(1);
    });

    it("start() 把他 owner 的 running image_refinement 退回 pending，hostRecovery 带 restart，retryCount 与 payload 不变", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = runningRow(center, db, "image_refinement", {
        owner: "worker-prev",
        heartbeatAt: now(),
      });
      db.update(tasks).set({ retryCount: 1 }).where(eq(tasks.id, task.id)).run();
      const before = center.get(task.id);

      center.start();
      center.stop();

      const row = center.get(task.id);
      expect(row).toMatchObject({ state: "pending", retryCount: 1, workerOwner: null });
      expect(readHostRecoveryMarker(row?.payload)).toMatchObject({ count: 1, reason: "restart" });
      const { hostRecovery: _marker, ...restPayload } = (row?.payload ?? {}) as Record<
        string,
        unknown
      >;
      expect(restPayload).toEqual(before?.payload ?? {});
    });

    it.each(
      TaskType.options.filter(
        (type) => !(HOST_RESUMABLE_TASK_TYPES as readonly string[]).includes(type),
      ),
    )("start() 对 %s 行为不变：仍取消，不写回收标记", (type) => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = runningRow(center, db, type, { owner: "worker-prev", heartbeatAt: now() });
      center.start();
      center.stop();
      const row = center.get(task.id);
      expect(row?.state).toBe("cancelled");
      expect(readHostRecoveryMarker(row?.payload)).toBeNull();
    });

    it("运行期心跳超时的 video_generation 同样退回 pending（lease_expired），新鲜租约不动", async () => {
      vi.useFakeTimers();
      const db = makeDb();
      const center = new TaskCenter(db);
      center.start();
      const stale = runningRow(center, db, "video_generation", {
        owner: "hmr-dead",
        heartbeatAt: now(),
      });
      const live = runningRow(center, db, "video_generation", {
        owner: "hmr-live",
        heartbeatAt: now(),
      });
      const heartbeat = setInterval(() => {
        db.update(tasks).set({ workerHeartbeatAt: now() }).where(eq(tasks.id, live.id)).run();
      }, 5_000);
      try {
        await vi.advanceTimersByTimeAsync(41_000);
        expect(center.get(stale.id)?.state).toBe("pending");
        expect(readHostRecoveryMarker(center.get(stale.id)?.payload)).toMatchObject({
          count: 1,
          reason: "lease_expired",
        });
        expect(center.get(live.id)?.state).toBe("running");
      } finally {
        center.stop();
        clearInterval(heartbeat);
        db.$client.close();
        vi.useRealTimers();
      }
    });

    it("续跑被派发时 worker 能读到回收标记；再次被回收累加计数，到上限后改为取消", async () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const seen: Array<number | null> = [];
      let release = () => {};
      center.registerWorker("video_generation", async (task) => {
        seen.push(readHostRecoveryMarker(task.payload)?.count ?? null);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      const task = runningRow(center, db, "video_generation", {
        owner: "worker-prev",
        heartbeatAt: now(),
      });
      try {
        for (let round = 1; round <= HOST_RECOVERY_MAX_ATTEMPTS; round += 1) {
          // 每一轮都是「上一个进程」留下的 running：先让本实例回收，再被派发。
          center.start();
          center.stop();
          expect(center.get(task.id)?.state).toBe("pending");
          expect(readHostRecoveryMarker(center.get(task.id)?.payload)?.count).toBe(round);
          const ticking = center.tick();
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(seen.at(-1)).toBe(round);
          release();
          await ticking;
          db.update(tasks)
            .set({ state: "running", workerOwner: "worker-prev", workerHeartbeatAt: now() })
            .where(eq(tasks.id, task.id))
            .run();
        }
        center.start();
        center.stop();
        expect(center.get(task.id)?.state).toBe("cancelled");
      } finally {
        release();
        db.$client.close();
      }
    });

    it("重复 start 对已退回 pending 的行幂等：不重复计数", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = runningRow(center, db, "video_generation", {
        owner: "worker-prev",
        heartbeatAt: now(),
      });
      center.start();
      center.stop();
      center.start();
      center.stop();
      expect(readHostRecoveryMarker(center.get(task.id)?.payload)?.count).toBe(1);
      expect(center.get(task.id)?.state).toBe("pending");
    });

    it("已回收的任务仍算活动任务：同一件事的 createOrReuseActive 复用它而不是新建重复行", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const input = {
        projectId: "p1",
        type: "video_generation",
        relatedObject: { kind: "video_track", id: "trk-1" },
        model: "m1",
        payload: { shot: 3, billingReference: "bill-1" },
      } as const;
      const task = runningRow(center, db, "video_generation", {
        owner: "worker-prev",
        heartbeatAt: now(),
      });
      center.start();
      center.stop();
      const again = center.createOrReuseActive(input);
      expect(again.reused).toBe(true);
      expect(again.task.id).toBe(task.id);
    });
  });

  describe("D-214 对账判未受理后的重新入队（reconciled_absent）", () => {
    /** 造一行已 failed 的任务，模拟 worker 以 AsyncJobPendingError(retry:false) 结束后的状态。 */
    function failedRow(
      center: TaskCenter,
      db: ReturnType<typeof makeDb>,
      type: TaskType,
      extra: Partial<typeof tasks.$inferInsert> = {},
    ) {
      const task = center.create({
        projectId: "p1",
        type,
        relatedObject: { kind: "video_track", id: "trk-1" },
        model: "m1",
        payload: { shot: 3 },
      });
      db.update(tasks)
        .set({
          state: "failed",
          startTime: now(),
          endTime: now(),
          failureReason: "remote_receipt_exists: recover the original shot before retrying",
          retryCount: 1,
          ...extra,
        })
        .where(eq(tasks.id, task.id))
        .run();
      return task;
    }

    it("failed 的 video_generation 退回 pending 并写 reconciled_absent 标记，retryCount 与 payload 保留，不发 cancelled", () => {
      const db = makeDb();
      const events: TaskRow[] = [];
      const center = new TaskCenter(db, { onTaskChange: ({ task }) => events.push(task) });
      const task = failedRow(center, db, "video_generation");
      events.length = 0;

      const row = center.requeueAfterReconciledAbsent(task.id);

      expect(row).toMatchObject({
        state: "pending",
        retryCount: 1,
        failureReason: null,
        endTime: null,
        workerOwner: null,
        relatedObject: { kind: "video_track", id: "trk-1" },
      });
      expect(row?.payload).toMatchObject({ shot: 3 });
      expect(readHostRecoveryMarker(row?.payload)).toMatchObject({
        count: 1,
        reason: "reconciled_absent",
      });
      expect(events.map((event) => event.state)).toEqual(["pending"]);
    });

    it("只重新入队一次：第二次调用时任务已是 pending，不再累计", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = failedRow(center, db, "video_generation");
      center.requeueAfterReconciledAbsent(task.id);
      center.requeueAfterReconciledAbsent(task.id);
      expect(readHostRecoveryMarker(center.get(task.id)?.payload)?.count).toBe(1);
    });

    it("预算沿用 HOST_RECOVERY_MAX_ATTEMPTS：与重启回收共用计数，耗尽后维持 failed 并保留原因", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = failedRow(center, db, "video_generation", {
        payload: {
          shot: 3,
          hostRecovery: { count: HOST_RECOVERY_MAX_ATTEMPTS, reason: "restart", at: 1 },
        },
      });
      const row = center.requeueAfterReconciledAbsent(task.id);
      expect(row?.state).toBe("failed");
      expect(row?.failureReason).toContain("remote_receipt_exists");
      expect(readHostRecoveryMarker(row?.payload)?.count).toBe(HOST_RECOVERY_MAX_ATTEMPTS);
    });

    it("非 failed 的任务不动（running / cancelled / succeeded）", () => {
      const db = makeDb();
      const center = new TaskCenter(db);
      for (const state of ["running", "cancelled", "succeeded"] as const) {
        const task = failedRow(center, db, "video_generation", { state });
        expect(center.requeueAfterReconciledAbsent(task.id)?.state).toBe(state);
        expect(readHostRecoveryMarker(center.get(task.id)?.payload)).toBeNull();
      }
    });

    it.each(
      TaskType.options.filter(
        (type) => !(HOST_RESUMABLE_TASK_TYPES as readonly string[]).includes(type),
      ),
    )("其它任务类型 %s 不受影响：仍是 failed，不写标记", (type) => {
      const db = makeDb();
      const center = new TaskCenter(db);
      const task = failedRow(center, db, type);
      expect(center.requeueAfterReconciledAbsent(task.id)?.state).toBe("failed");
      expect(readHostRecoveryMarker(center.get(task.id)?.payload)).toBeNull();
    });

    it("不存在的任务返回 undefined", () => {
      const center = new TaskCenter(makeDb());
      expect(center.requeueAfterReconciledAbsent("nope")).toBeUndefined();
    });
  });
});

/** 池策略由测试完全掌控的中心：全局上限放宽，避免它干扰池级断言。 */
function poolCenter(policy: Partial<PoolPolicy>, gates: Map<string, () => void>) {
  const center = new TaskCenter(makeDb(), { maxConcurrency: 64, policy });
  for (const type of ["asset_image_generation", "video_generation", "voice_binding"] as const) {
    center.registerWorker(type, gatedWorker(gates));
  }
  return center;
}

describe("TaskCenter — provider-pool scheduler", () => {
  /** 各池共用的默认策略，测试只覆盖关心的那一项。 */
  const basePolicy = (over: Partial<PoolPolicy> = {}): Partial<PoolPolicy> => ({
    poolKey: () => "comfyui",
    concurrency: () => 3,
    rateLimitPerMin: () => 0,
    healthy: () => true,
    priority: () => 0,
    ...over,
  });

  it("caps a pool at its concurrency limit", async () => {
    const gates = new Map<string, () => void>();
    const center = poolCenter(basePolicy({ concurrency: () => 2 }), gates);
    const ids = [1, 2, 3, 4].map(
      () => center.create({ projectId: "p1", type: "asset_image_generation" }).id,
    );
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ running: 2, pending: 2 });
  });

  it("lowering the limit lets running jobs finish and blocks dispatch until active < limit", async () => {
    const gates = new Map<string, () => void>();
    let limit = 3;
    const center = poolCenter(basePolicy({ concurrency: () => limit }), gates);
    const ids = [1, 2, 3, 4].map(
      () => center.create({ projectId: "p1", type: "asset_image_generation" }).id,
    );

    center.tick();
    await flush();
    expect(stateCounts(center, ids).running).toBe(3);

    // 中途调低限额：不取消已在跑的任务，也不再派发新的。
    limit = 1;
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ running: 3, pending: 1 });

    // 放行两个：活动数降到 1，仍等于新限额 → 依旧不派发。
    const running = ids.filter((id) => center.get(id)?.state === "running");
    gates.get(running[0] as string)?.();
    gates.get(running[1] as string)?.();
    await flush();
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ succeeded: 2, running: 1, pending: 1 });

    // 放行最后一个：活动数 0 < 1，排队的那条才被派发。
    gates.get(running[2] as string)?.();
    await flush();
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ succeeded: 3, running: 1 });
  });

  it("raising the limit dispatches more on the next tick", async () => {
    const gates = new Map<string, () => void>();
    let limit = 1;
    const center = poolCenter(basePolicy({ concurrency: () => limit }), gates);
    const ids = [1, 2, 3].map(
      () => center.create({ projectId: "p1", type: "asset_image_generation" }).id,
    );
    center.tick();
    await flush();
    expect(stateCounts(center, ids).running).toBe(1);
    limit = 3;
    center.tick();
    await flush();
    expect(stateCounts(center, ids).running).toBe(3);
  });

  it("holds a pool whose provider is unhealthy, then dispatches on recovery", async () => {
    const gates = new Map<string, () => void>();
    let up = false;
    const center = poolCenter(basePolicy({ healthy: () => up }), gates);
    const id = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    center.tick();
    await flush();
    expect(center.get(id)?.state).toBe("pending");
    up = true;
    center.tick();
    await flush();
    expect(center.get(id)?.state).toBe("running");
  });

  it("respects a per-minute rate limit independent of concurrency", async () => {
    const gates = new Map<string, () => void>();
    const center = poolCenter(
      basePolicy({ concurrency: () => 10, rateLimitPerMin: () => 2 }),
      gates,
    );
    const ids = [1, 2, 3].map(
      () => center.create({ projectId: "p1", type: "asset_image_generation" }).id,
    );
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ running: 2, pending: 1 });
    // 紧接着再 tick 一次：窗口内额度没恢复，还是只跑 2 条。
    center.tick();
    await flush();
    expect(stateCounts(center, ids)).toEqual({ running: 2, pending: 1 });
  });

  it("schedules fairly so one project cannot monopolize a pool", async () => {
    const gates = new Map<string, () => void>();
    const center = poolCenter(basePolicy({ concurrency: () => 2 }), gates);
    // 项目 A 先排三条、B 排一条；只有两个槽位时，公平调度必须给 B 一个，
    // 而不是让 A 跑两条。
    const a = [1, 2, 3].map(
      () => center.create({ projectId: "A", type: "asset_image_generation" }).id,
    );
    const b = center.create({ projectId: "B", type: "asset_image_generation" }).id;
    center.tick();
    await flush();
    const runningA = a.filter((id) => center.get(id)?.state === "running").length;
    expect(runningA).toBe(1);
    expect(center.get(b)?.state).toBe("running");
  });

  it("dispatches higher-priority task types first within a pool", async () => {
    const gates = new Map<string, () => void>();
    // voice_binding 优先级 0，图片任务 1；只有一个槽位。
    const center = poolCenter(
      basePolicy({
        concurrency: () => 1,
        priority: (t) => (t.type === "voice_binding" ? 0 : 1),
      }),
      gates,
    );
    const img = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const voice = center.create({ projectId: "p1", type: "voice_binding" }).id;
    center.tick();
    await flush();
    expect(center.get(voice)?.state).toBe("running");
    expect(center.get(img)?.state).toBe("pending");
  });

  it("separates pools: a busy image pool does not block a video pool", async () => {
    const gates = new Map<string, () => void>();
    const center = poolCenter(
      basePolicy({
        poolKey: (t) => (t.type === "video_generation" ? "vid" : "img"),
        concurrency: () => 1,
      }),
      gates,
    );
    const img = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const img2 = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const vid = center.create({ projectId: "p1", type: "video_generation" }).id;
    center.tick();
    await flush();
    expect(center.get(img)?.state).toBe("running"); // 图片池有名额
    expect(center.get(img2)?.state).toBe("pending"); // 图片池已满
    expect(center.get(vid)?.state).toBe("running"); // 视频池独立，不受影响
  });

  it("serializes tasks with the same serial key even when the pool has free capacity", async () => {
    const gates = new Map<string, () => void>();
    const center = poolCenter(
      basePolicy({
        concurrency: () => 4,
        serialKey: (t) =>
          t.type === "chapter_writing" && t.relatedObject?.kind === "chapter"
            ? `novel:${String(t.payload?.novelId ?? "unknown")}`
            : null,
      }),
      gates,
    );
    center.registerWorker("chapter_writing", gatedWorker(gates));

    const first = center.create({
      projectId: "p1",
      type: "chapter_writing",
      relatedObject: { kind: "chapter", id: "chp_1" },
      payload: { novelId: "nvl_1" },
    }).id;
    const second = center.create({
      projectId: "p1",
      type: "chapter_writing",
      relatedObject: { kind: "chapter", id: "chp_2" },
      payload: { novelId: "nvl_1" },
    }).id;
    const otherNovel = center.create({
      projectId: "p1",
      type: "chapter_writing",
      relatedObject: { kind: "chapter", id: "chp_other" },
      payload: { novelId: "nvl_2" },
    }).id;

    center.tick();
    await flush();
    expect(center.get(first)?.state).toBe("running");
    expect(center.get(second)?.state).toBe("pending");
    expect(center.get(otherNovel)?.state).toBe("running");

    gates.get(first)?.();
    await flush();
    center.tick();
    await flush();
    expect(center.get(second)?.state).toBe("running");
  });

  it("cooperatively cancels a running job and frees the slot", async () => {
    const aborted = new Map<string, () => void>();
    const center = new TaskCenter(makeDb(), {
      maxConcurrency: 8,
      policy: { poolKey: () => "comfyui", concurrency: () => 1 },
    });
    center.registerWorker(
      "asset_image_generation",
      (task, signal) =>
        new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(new Error("aborted"));
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          aborted.set(task.id, () => reject(new Error("aborted")));
        }),
    );
    const running = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const queued = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    center.tick();
    await flush();
    expect(center.get(running)?.state).toBe("running");
    expect(center.get(queued)?.state).toBe("pending"); // 池已满（上限 1）

    center.cancel(running);
    await flush();
    expect(center.get(running)?.state).toBe("cancelled");

    // 名额释放 → 排队的那条被派发。
    center.tick();
    await flush();
    expect(center.get(queued)?.state).toBe("running");
  });

  it("dispatches the next queued task as soon as a running worker releases its submission slot", async () => {
    const gates = new Map<string, () => void>();
    const center = new TaskCenter(makeDb(), {
      pollMs: 100_000,
      maxConcurrency: 8,
      policy: { poolKey: () => "comfyui", concurrency: () => 1 },
    });
    center.registerWorker("asset_image_generation", (task, _signal, controls) => {
      controls.releaseSchedulingSlot();
      return new Promise<void>((resolve) => gates.set(task.id, resolve));
    });
    center.start();

    const first = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const second = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    await flush();
    await flush();

    expect(center.get(first)?.state).toBe("running");
    expect(center.get(second)?.state).toBe("running");

    gates.get(first)?.();
    gates.get(second)?.();
    await flush();
    center.stop();
  });

  it("immediately dispatches queued work when a cancelled worker cannot settle promptly", async () => {
    const gates = new Map<string, () => void>();
    const center = new TaskCenter(makeDb(), {
      pollMs: 100_000,
      maxConcurrency: 8,
      policy: { poolKey: () => "comfyui", concurrency: () => 1 },
    });
    center.registerWorker(
      "asset_image_generation",
      (task) => new Promise<void>((resolve) => gates.set(task.id, resolve)),
    );
    center.start();

    const first = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    const second = center.create({ projectId: "p1", type: "asset_image_generation" }).id;
    await flush();
    expect(center.get(first)?.state).toBe("running");
    expect(center.get(second)?.state).toBe("pending");

    center.cancel(first);
    await flush();
    await flush();

    expect(center.get(first)?.state).toBe("cancelled");
    expect(center.get(second)?.state).toBe("running");

    gates.get(first)?.();
    gates.get(second)?.();
    await flush();
    center.stop();
  });

  it("preserves queued work but reclaims ownerless persisted running rows on start", async () => {
    const db = makeDb();
    // 模拟上一个进程留下来的未结束行。
    db.insert(tasks)
      .values([
        {
          id: "tsk_orphan_running",
          projectId: "p1",
          type: "asset_image_generation",
          relatedObject: null,
          model: null,
          description: "",
          state: "running",
          startTime: now(),
          endTime: null,
          failureReason: null,
          retryCount: 0,
          maxRetries: 2,
          payload: {},
          createdAt: now(),
        },
        {
          id: "tsk_orphan_pending",
          projectId: "p1",
          type: "asset_image_generation",
          relatedObject: null,
          model: null,
          description: "",
          state: "pending",
          startTime: null,
          endTime: null,
          failureReason: null,
          retryCount: 0,
          maxRetries: 2,
          payload: {},
          createdAt: now(),
        },
      ])
      .run();
    const center = new TaskCenter(db, { pollMs: 100000 });
    let dispatched = false;
    center.registerWorker("asset_image_generation", async () => {
      dispatched = true;
    });
    center.start();
    await center.tick();
    center.stop();
    expect(center.get("tsk_orphan_running")?.state).toBe("cancelled");
    expect(center.get("tsk_orphan_pending")?.state).toBe("succeeded");
    expect(dispatched).toBe(true);
  });
});

// 回归说明：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
describe("regression: 图片派发事实不被旧任务快照覆盖且不破坏活动去重（2026-10-16-漫剧全流程故障修复）", () => {
  it("同一旧任务快照先后写入两个诊断键时均保留", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "original" },
    });

    recordTaskOutputDiagnostic(db, task, "imageDispatch", {
      state: "accepted",
      remoteJobId: "remote-1",
    });
    recordTaskOutputDiagnostic(db, task, "imageQuality", { status: "unavailable" });

    expect(center.get(task.id)?.payload).toEqual({
      instruction: "original",
      outputDiagnostics: {
        imageDispatch: { state: "accepted", remoteJobId: "remote-1" },
        imageQuality: { status: "unavailable" },
      },
    });
    expect(center.get(task.id)?.state).toBe("pending");
  });

  it("诊断合并到当前 payload 并保留最新业务字段", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "old" },
    });
    db.update(tasks)
      .set({
        payload: {
          instruction: "current",
          hostRecovery: { count: 1, reason: "restart", at: 1 },
          outputDiagnostics: {
            imageDispatch: { state: "produced", resultRef: "images/result.png" },
          },
        },
      })
      .where(eq(tasks.id, task.id))
      .run();

    recordTaskOutputDiagnostic(db, task, "imageQuality", { status: "unavailable" });

    expect(center.get(task.id)?.payload).toEqual({
      instruction: "current",
      hostRecovery: { count: 1, reason: "restart", at: 1 },
      outputDiagnostics: {
        imageDispatch: { state: "produced", resultRef: "images/result.png" },
        imageQuality: { status: "unavailable" },
      },
    });
  });

  it("输出诊断持久化后仍复用等价活动任务", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const input = {
      projectId: "p1",
      type: "asset_image_generation" as const,
      model: "image-model",
      relatedObject: { kind: "asset", id: "asset-1" },
      payload: { instruction: "original" },
    };
    const first = center.createOrReuseActive(input);
    recordTaskOutputDiagnostic(db, first.task, "imageDispatch", { state: "started" });

    const second = center.createOrReuseActive(input);

    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(center.list("p1")).toHaveLength(1);
    expect(second.task.payload?.outputDiagnostics).toEqual({ imageDispatch: { state: "started" } });
  });

  it("任务等价比较仅忽略两端运行字段", () => {
    const center = new TaskCenter(makeDb());
    const first = center.createOrReuseActive({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "original" },
    });
    const second = center.createOrReuseActive({
      projectId: "p1",
      type: "asset_image_generation",
      payload: {
        instruction: "original",
        hostRecovery: { count: 1, reason: "restart", at: 1 },
        outputDiagnostics: { imageDispatch: { state: "accepted", remoteJobId: "remote-1" } },
      },
    });

    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
  });

  it("业务 payload 字段变化时仍创建新任务", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const first = center.createOrReuseActive({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "original" },
    });
    recordTaskOutputDiagnostic(db, first.task, "imageDispatch", { state: "started" });

    const second = center.createOrReuseActive({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "changed" },
    });

    expect(second.reused).toBe(false);
    expect(second.task.id).not.toBe(first.task.id);
    expect(center.list("p1")).toHaveLength(2);
  });

  it("跨项目任务不得写入诊断", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      payload: { instruction: "original" },
    });
    recordTaskOutputDiagnostic(db, task, "imageDispatch", {
      state: "accepted",
      remoteJobId: "remote-1",
    });
    const before = center.get(task.id);

    recordTaskOutputDiagnostic(db, { ...task, projectId: "p2" }, "imageDispatch", {
      state: "not_accepted",
    });

    expect(center.get(task.id)).toEqual(before);
    expect(center.list("p2")).toEqual([]);
  });

  it("诊断目标已删除时不创建或修改任务行", () => {
    const db = makeDb();
    const center = new TaskCenter(db);
    const task = center.create({ projectId: "p1", type: "asset_image_generation" });
    const before = center.list("p1");

    recordTaskOutputDiagnostic(db, { ...task, id: "missing-task" }, "imageDispatch", {
      state: "started",
    });

    expect(center.list("p1")).toEqual(before);
  });
});
