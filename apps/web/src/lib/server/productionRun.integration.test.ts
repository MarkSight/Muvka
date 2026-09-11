import { join } from "node:path";
import {
  createDb,
  eq,
  productionEvents,
  productionOperations,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import type { CreativePlan } from "@markartland/shared";
import { now } from "@markartland/shared";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { comicDramaPlan } from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { createOperationContext } from "./dataObjects/contracts";
import { commitPlanPatch, saveCreativePlan } from "./dataObjects/creativePlanCommands";
import {
  appendRunEvent,
  controlRun,
  startProductionRun,
  transitionOperation,
} from "./dataObjects/productionRunCommands";
import { requestProductionDecision } from "./productionDecisions";
import {
  computeReconcilePlan,
  drainProductionOutbox,
  handleProductionTaskChange,
  reconcileProductionRuns,
  reconcileRun,
} from "./productionReconciler";
import { readRunView } from "./productionRunReadModel";

const migrationsFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_run", userId: "usr_1", name: "runs", createdAt: 1, updatedAt: 1 })
    .run();
  const plan = comicDramaPlan({ projectId: "prj_run", planId: "plan_run" }) as CreativePlan;
  const saved = saveCreativePlan(
    db,
    createOperationContext({
      projectId: "prj_run",
      actor: "user",
      source: "api",
      operationId: "op_seed_plan",
    }),
    {
      plan,
      requestId: "req_seed_plan",
    },
  );
  if (!saved.ok) throw new Error(`plan seed failed: ${saved.message}`);
  return { db, plan };
}

function start(db: ReturnType<typeof fixture>["db"], requestId: string) {
  return startProductionRun(
    db,
    createOperationContext({
      projectId: "prj_run",
      actor: "user",
      source: "api",
      operationId: "op_start",
    }),
    {
      projectId: "prj_run",
      planRef: { planId: "plan_run", revision: 3 },
      deliverableIds: ["dlv_ep1"],
      executionMode: "auto",
      requestId,
      actor: "user_7",
    },
  );
}

describe("production run commands", () => {
  it("starts a run, replays the same request, and rejects same-id-different-content", () => {
    const { db } = fixture();
    const first = start(db, "req_start_1");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.run.status).toBe("running");
    expect(first.value.run.scenario).toBe("comic_drama");

    const replay = start(db, "req_start_1");
    expect(replay.ok).toBe(true);
    expect(replay.ok && replay.reused).toBe(true);
    if (replay.ok && first.ok) {
      expect(replay.value.run.id).toBe(first.value.run.id);
    }

    const conflicting =
      start(db, "req_start_1") &&
      startProductionRun(
        db,
        createOperationContext({
          projectId: "prj_run",
          actor: "user",
          source: "api",
          operationId: "op_start",
        }),
        {
          projectId: "prj_run",
          planRef: { planId: "plan_run", revision: 3 },
          deliverableIds: ["dlv_ep1", "dlv_cover"],
          executionMode: "auto",
          requestId: "req_start_1",
          actor: "user_7",
        },
      );
    expect(conflicting).toMatchObject({ ok: false, code: "version_conflict" });
  });

  it("starts against the plan revision and fails with a named invariant when the plan is missing", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);
    db.insert(users)
      .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({ id: "prj_run", userId: "usr_1", name: "runs", createdAt: 1, updatedAt: 1 })
      .run();
    expect(() =>
      startProductionRun(
        db,
        createOperationContext({
          projectId: "prj_run",
          actor: "user",
          source: "api",
          operationId: "op_start",
        }),
        {
          projectId: "prj_run",
          planRef: { planId: "plan_run", revision: 3 },
          deliverableIds: ["dlv_ep1"],
          executionMode: "auto",
          requestId: "req_no_plan",
          actor: "user_7",
        },
      ),
    ).toThrowError(/plan_missing/);
  });

  it("controls the run with CAS on the run revision", () => {
    const { db } = fixture();
    const started = start(db, "req_ctrl");
    if (!started.ok) throw new Error("start failed");

    const wrongRevision = controlRun(
      db,
      createOperationContext({
        projectId: "prj_run",
        actor: "user",
        source: "api",
        operationId: "op_ctrl",
        expectedVersion: 99,
      }),
      { runId: started.value.run.id, action: "pause", actor: "user_7" },
    );
    expect(wrongRevision).toMatchObject({ ok: false, code: "version_conflict" });

    const paused = controlRun(
      db,
      createOperationContext({
        projectId: "prj_run",
        actor: "user",
        source: "api",
        operationId: "op_ctrl",
        expectedVersion: 0,
      }),
      { runId: started.value.run.id, action: "pause", actor: "user_7" },
    );
    expect(paused.ok).toBe(true);
    if (paused.ok) expect(paused.value.run.status).toBe("paused");
  });
});

describe("production reconciler", () => {
  it("keeps the frozen plan revision when the user edits the current plan", () => {
    const { db, plan } = fixture();
    const started = start(db, "frozen-plan");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "user",
      source: "api",
      operationId: "frozen-plan",
    });
    const before = reconcileRun(db, ctx, started.value.run.id);
    if (!before.ok) throw new Error(before.message);
    const patched = commitPlanPatch(
      db,
      { ...ctx, expectedVersion: 0 },
      {
        patch: {
          patchId: "new-mode",
          planId: plan.planId,
          baseRevision: plan.revision,
          summary: "Change mode",
          ops: [{ op: "upsert_groups", groups: [{ ...plan.groups[0]!, mode: "text" }] }],
        },
        requestId: "new-mode",
      },
    );
    expect(patched.ok, JSON.stringify(patched)).toBe(true);
    const after = reconcileRun(db, ctx, started.value.run.id);
    expect(after.ok && after.value.blocked).toEqual(before.value.blocked);
  });
  it("does not silently retry an exhausted production operation", () => {
    const { db } = fixture();
    const started = start(db, "exhaustion");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "exhaustion",
    });
    const first = reconcileRun(db, ctx, started.value.run.id);
    if (!first.ok) throw new Error(first.message);
    const pending = first.value.enqueued[0]!;
    expect(
      transitionOperation(
        db,
        started.value.run.id,
        "prj_run",
        pending.operationKey,
        pending.attempt,
        "exhausted",
      ).ok,
    ).toBe(true);
    const next = reconcileRun(db, ctx, started.value.run.id);
    expect(next.ok && next.value.enqueued).toEqual([]);
    expect(next.ok && next.value.blocked).toContainEqual({
      operationKey: pending.operationKey,
      reason: "attempts_exhausted",
    });
  });
  it("does not dispatch a committed outbox entry after pause", () => {
    const { db } = fixture();
    const started = start(db, "pause-before-drain");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "user",
      source: "api",
      operationId: "pause-before-drain",
    });
    reconcileRun(db, ctx, started.value.run.id);
    expect(
      controlRun(db, ctx, { runId: started.value.run.id, action: "pause", actor: "user_7" }).ok,
    ).toBe(true);
    const center = new TaskCenter(db);
    const drained = drainProductionOutbox(db, center);
    expect(drained.ok && drained.value.dispatched).toBe(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
  it("does not enqueue work while a durable creative decision is pending", () => {
    const { db } = fixture();
    const started = start(db, "pending-decision");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "agent",
      source: "agent_tool",
      operationId: "decision-block",
    });
    expect(
      requestProductionDecision(db, ctx, {
        runId: started.value.run.id,
        decisionId: "style",
        kind: "style",
        question: "Choose style",
        snapshotHash: "snapshot",
        requestId: "style-request",
      }).ok,
    ).toBe(true);
    const result = reconcileRun(db, ctx, started.value.run.id);
    expect(result.ok && result.value.pendingDecisions).toEqual(["style"]);
    expect(result.ok && result.value.enqueued).toEqual([]);
    expect(db.select().from(productionOperations).all()).toHaveLength(0);
  });
  it("projects completed and missing deliverables from durable completion events", () => {
    const { db } = fixture();
    const started = start(db, "read-deliverables");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const before = readRunView(db, runId);
    expect(before.ok && before.value.view.missingDeliverables).toEqual(["dlv_ep1"]);
    appendRunEvent(db, {
      runId,
      projectId: "prj_run",
      type: "deliverable_completed",
      actor: "worker",
      payload: { deliverableId: "dlv_ep1" },
    });
    const after = readRunView(db, runId);
    expect(after.ok && after.value.view.completedDeliverables).toEqual(["dlv_ep1"]);
    expect(after.ok && after.value.view.missingDeliverables).toEqual([]);
  });
  it("rejects stale plan revisions and unknown deliverables before creating a run", () => {
    const { db } = fixture();
    const context = createOperationContext({
      projectId: "prj_run",
      actor: "user",
      source: "api",
      operationId: "validate-start",
    });
    for (const [revision, deliverableIds] of [
      [2, ["dlv_ep1"]],
      [3, ["missing"]],
    ] as const) {
      const result = startProductionRun(db, context, {
        projectId: "prj_run",
        planRef: { planId: "plan_run", revision },
        deliverableIds: [...deliverableIds],
        executionMode: "auto",
        requestId: `invalid-${revision}`,
        actor: "user_7",
      });
      expect(result.ok).toBe(false);
    }
    expect(db.select().from(productionEvents).all()).toHaveLength(0);
  });
  it("enqueues prepare first, generate after, and dedupes in-flight work", () => {
    const { db } = fixture();
    const started = start(db, "req_rec_1");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "op_rec",
    });

    const first = reconcileRun(db, ctx, started.value.run.id);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // prepare_materials is enqueued; generate_media waits on it
    expect(first.value.enqueued).toHaveLength(1);
    expect(first.value.enqueued[0]?.operationKey).toContain("prepare_materials");
    expect(first.value.blocked).toHaveLength(4);
    expect(first.value.blocked[0]?.operationKey).toContain("generate_media");

    const second = reconcileRun(db, ctx, started.value.run.id);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.enqueued).toHaveLength(0);
      expect(second.value.inFlight).toHaveLength(1);
    }
  });

  it("chains prepare→generate, reuses succeeded operations, and re-attempts failures", () => {
    const { db } = fixture();
    const started = start(db, "req_rec_2");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "op_rec",
    });

    const first = reconcileRun(db, ctx, started.value.run.id);
    if (!first.ok) throw new Error("reconcile failed");
    const prepareKey = first.value.enqueued[0]!.operationKey;
    transitionOperation(
      db,
      started.value.run.id,
      "prj_run",
      prepareKey,
      first.value.enqueued[0]!.attempt,
      "succeeded",
      {
        outputRefs: ["manifest_1"],
      },
    );

    const second = reconcileRun(db, ctx, started.value.run.id);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.reused).toContain(prepareKey);
    expect(second.value.enqueued).toHaveLength(1);
    expect(second.value.enqueued[0]?.operationKey).toContain("generate_media");

    const generateKey = second.value.enqueued[0]!.operationKey;
    const generateAttempt = second.value.enqueued[0]!.attempt;
    transitionOperation(
      db,
      started.value.run.id,
      "prj_run",
      generateKey,
      generateAttempt,
      "failed",
    );

    const third = reconcileRun(db, ctx, started.value.run.id);
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.value.enqueued).toHaveLength(1);
      expect(third.value.enqueued[0]?.attempt).toBe(2);
      expect(third.value.enqueued[0]?.operationKey).toContain("generate_media");
    }
  });

  it("does not enqueue anything for paused runs and never mutates on read", () => {
    const { db } = fixture();
    const started = start(db, "req_rec_4");
    if (!started.ok) throw new Error("start failed");
    controlRun(
      db,
      createOperationContext({
        projectId: "prj_run",
        actor: "user",
        source: "api",
        operationId: "op_ctrl",
        expectedVersion: 0,
      }),
      { runId: started.value.run.id, action: "pause", actor: "user_7" },
    );
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "op_rec",
    });
    const pausedReconcile = reconcileRun(db, ctx, started.value.run.id);
    expect(pausedReconcile.ok).toBe(true);
    if (pausedReconcile.ok) {
      expect(pausedReconcile.value.enqueued).toHaveLength(0);
      expect(pausedReconcile.value.status).toBe("paused");
    }

    // GET-only reads stay side-effect free: event count unchanged after reads
    const read = readRunView(db, started.value.run.id);
    expect(read.ok).toBe(true);
    const readAgain = readRunView(db, started.value.run.id);
    if (read.ok && readAgain.ok) {
      expect(readAgain.value.events.length).toBe(read.value.events.length);
    }
  });

  it("replays an outbox intent after task creation and marks it delivered once", () => {
    const { db } = fixture();
    const started = start(db, "req_outbox_1");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "op_outbox",
    });
    const reconciled = reconcileRun(db, ctx, started.value.run.id);
    if (!reconciled.ok) throw new Error("reconcile failed");
    const pending = reconciled.value.enqueued[0];
    if (!pending) throw new Error("no operation was enqueued");

    // Simulate a process dying after TaskCenter committed its row but before
    // the outbox marker was advanced. A second center must reuse that row.
    const centerA = new TaskCenter(db);
    const operation = db
      .select()
      .from(productionOperations)
      .where(eq(productionOperations.runId, started.value.run.id))
      .get();
    if (!operation) throw new Error("operation was not persisted");
    centerA.createOrReuseByOperation({
      projectId: "prj_run",
      type: "production_operation",
      operationKey: operation.operationKey,
      attempt: operation.attempt,
      relatedObject: { kind: "production_operation", id: operation.id },
      payload: {
        runId: operation.runId,
        operationKey: operation.operationKey,
        attempt: operation.attempt,
      },
      description: "production outbox test",
    });

    const centerB = new TaskCenter(db);
    const drained = drainProductionOutbox(db, centerB);
    expect(drained).toMatchObject({
      ok: true,
      value: { scanned: 1, dispatched: 1, reused: 1, blocked: 0 },
    });
    expect(centerB.list("prj_run")).toHaveLength(1);
    const replay = drainProductionOutbox(db, centerB);
    expect(replay).toMatchObject({
      ok: true,
      value: { scanned: 0, dispatched: 0, reused: 0, blocked: 0 },
    });
    expect(pending.attempt).toBe(1);
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "operation_enqueued"),
    ).toHaveLength(1);
  });

  it("turns a stale cancelled task into a recoverable next operation attempt", () => {
    const { db } = fixture();
    const started = start(db, "req_recovery_1");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "op_recovery",
    });
    const reconciled = reconcileRun(db, ctx, started.value.run.id);
    if (!reconciled.ok) throw new Error("reconcile failed");
    const operation = db
      .select()
      .from(productionOperations)
      .where(eq(productionOperations.runId, started.value.run.id))
      .get();
    if (!operation) throw new Error("operation was not persisted");
    const center = new TaskCenter(db);
    const task = center.createOrReuseByOperation({
      projectId: "prj_run",
      type: "production_operation",
      operationKey: operation.operationKey,
      attempt: operation.attempt,
      relatedObject: { kind: "production_operation", id: operation.id },
      payload: {
        runId: operation.runId,
        operationKey: operation.operationKey,
        attempt: operation.attempt,
      },
    }).task;
    db.update(tasks)
      .set({ state: "running", workerOwner: "dead-worker", workerHeartbeatAt: now() - 60_000 })
      .where(eq(tasks.id, task.id))
      .run();

    const recoveringCenter = new TaskCenter(db, {
      onTaskChange: (event) => {
        const handled = handleProductionTaskChange(db, event);
        if (!handled.ok) throw new Error(handled.message);
        if (event.task.state === "cancelled") {
          const wake = reconcileProductionRuns(db, recoveringCenter, ctx);
          if (!wake.ok) throw new Error(wake.message);
        }
      },
    });
    recoveringCenter.start();
    recoveringCenter.stop();

    const attempts = db
      .select()
      .from(productionOperations)
      .where(eq(productionOperations.runId, started.value.run.id))
      .all()
      .sort((a, b) => a.attempt - b.attempt);
    expect(attempts.map((row) => row.state)).toEqual(["failed", "queued"]);
    expect(recoveringCenter.list("prj_run")).toHaveLength(2);
    expect(recoveringCenter.list("prj_run").some((row) => row.state === "cancelled")).toBe(true);
  });
});
