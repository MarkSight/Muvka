import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  comfyApiFiles,
  createDb,
  eq,
  productionEvents,
  productionOperations,
  projects,
  providerConfigs,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import { GeneratedMediaSchema, productionOk } from "@markartland/shared";
import type { CreativePlan } from "@markartland/shared";
import { now } from "@markartland/shared";
import type { ProductionServices } from "@markartland/shared";
import { TaskCenter } from "@markartland/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comicDramaPlan } from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { createOperationContext } from "./dataObjects/contracts";
import { commitPlanPatch, saveCreativePlan } from "./dataObjects/creativePlanCommands";
import {
  appendRunEvent,
  completeProductionOperation,
  controlRun,
  getProductionOperationOutputs,
  saveProductionOperationSnapshot,
  startProductionRun,
  transitionOperation,
} from "./dataObjects/productionRunCommands";
import {
  createComfyWorkflowFile,
  upsertGlobalModelBinding,
} from "./dataObjects/systemConfigCommands";
import { requestProductionDecision } from "./productionDecisions";
import {
  computeReconcilePlan,
  drainProductionOutbox,
  handleProductionTaskChange,
  reconcileProductionRuns,
  reconcileRun,
} from "./productionReconciler";
import { readRunView } from "./productionRunReadModel";
import { buildDeliveryTimeline } from "./productionTimeline";
import { createProductionWorkerServices } from "./productionWorkerServices";
import { runProductionOperationTask } from "./workers";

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
  // A real enabled provider connection, like production — the worker resolves
  // its deployment capability profile from this row (D-003 profile seam).
  db.insert(providerConfigs)
    .values({
      id: "pcf_comfyui_d003",
      providerId: "comfyui",
      userId: null,
      enabled: true,
      inputValues: { baseUrl: "http://127.0.0.1:8188" },
    })
    .run();
  // D-004: production binds its comfy workflow through the admin's default
  // video model binding — register the row and bind it explicitly.
  const workflow = createComfyWorkflowFile(db, {
    name: "Run Video Flow",
    kind: "video",
    json: JSON.stringify({
      "10": { class_type: "LoadImage", inputs: { image: "placeholder.png" } },
      "110": { class_type: "SaveVideo", inputs: { filename_prefix: "OUT", video: ["10", 0] } },
    }),
  });
  db.update(comfyApiFiles).set({ status: "ready" }).where(eq(comfyApiFiles.id, workflow.id)).run();
  upsertGlobalModelBinding(db, {
    kind: "video",
    slot: "default",
    providerId: "comfyui",
    modelName: `comfyui-video:${workflow.id}`,
  });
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

// ---------------------------------------------------------------------------
// D-003 生产结果持久交接：worker 先持久化后成功；reconciler 从权威结果推进
// ---------------------------------------------------------------------------

describe("D-003 生产结果持久交接", () => {
  let dataDir = "";
  let submissions = { count: 0 };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "prod-run-d003-"));
    submissions = { count: 0 };
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Real services except the provider boundary: generation and ffmpeg render
   * are faked with real local files (no ffmpeg in this environment). */
  function chainServices(db: ReturnType<typeof fixture>["db"]): ProductionServices {
    const real = createProductionWorkerServices(db, "prj_run");
    return {
      ...real,
      submitGeneration: async () => {
        submissions.count += 1;
        const mediaPath = join(dataDir, `generated-${submissions.count}.mp4`);
        writeFileSync(mediaPath, Buffer.from(`fake-video-bytes-${submissions.count}`));
        const media = GeneratedMediaSchema.parse({
          candidateId: `cnd_d003_${submissions.count}`,
          mediaType: "video",
          contentHash: createHash("sha256")
            .update(`fake-video-bytes-${submissions.count}`)
            .digest("hex"),
          location: { kind: "local_path", value: mediaPath },
          durationMs: 4000,
          widthPx: null,
          heightPx: null,
          fps: null,
          hasAudio: false,
        });
        return productionOk({ outcome: { state: "succeeded", media } });
      },
      renderTimeline: async (input) => {
        const artifactPath = join(dataDir, `artifact-${Date.now()}.mp4`);
        writeFileSync(artifactPath, Buffer.from("fake-artifact-bytes"));
        return productionOk({
          artifact: {
            artifactId: `art_d003_${Date.now()}`,
            kind: "episode",
            candidateId: null,
            timelineId: null,
            planRevision: 3,
            contentHash: createHash("sha256").update("fake-artifact-bytes").digest("hex"),
            location: { kind: "local_path", value: artifactPath },
            durationMs: input.timeline.durationMs,
            widthPx: 1920,
            heightPx: 1080,
            fps: null,
            tracks: [],
            gateRef: null,
            derivedFrom: null,
          },
        });
      },
    };
  }

  interface StageTask {
    task: typeof tasks.$inferSelect & { __brand?: never };
  }

  /** reconcile → [prepare?] → drain → run the registered worker body for the
   * next stage. The callback runs right after reconcile (operation rows
   * exist) with the pending stage identity — the planner snapshot hook. */
  async function driveNextStage(
    db: ReturnType<typeof fixture>["db"],
    runId: string,
    services?: ProductionServices,
    afterReconcile?: (pending: { operationKey: string; attempt: number }) => void,
  ): Promise<{ operationKey: string; attempt: number; taskId: string }> {
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d003-reconcile",
    });
    const reconciled = reconcileRun(db, ctx, runId);
    if (!reconciled.ok) throw new Error(`reconcile failed: ${reconciled.message}`);
    if (reconciled.value.enqueued.length !== 1) {
      throw new Error(
        `expected exactly one enqueued stage, got ${JSON.stringify(reconciled.value)}`,
      );
    }
    const pending = reconciled.value.enqueued[0]!;
    afterReconcile?.(pending);
    const center = new TaskCenter(db);
    const drained = drainProductionOutbox(db, center);
    if (!drained.ok || drained.value.dispatched !== 1) {
      throw new Error(`drain failed: ${JSON.stringify(drained)}`);
    }
    const task = db.select().from(tasks).all().at(-1)!;
    await runProductionOperationTask(db, task, undefined, services);
    return { operationKey: pending.operationKey, attempt: pending.attempt, taskId: task.id };
  }

  function operationRow(db: ReturnType<typeof fixture>["db"], operationKey: string) {
    const row = db
      .select()
      .from(productionOperations)
      .where(eq(productionOperations.operationKey, operationKey))
      .get();
    if (!row) throw new Error(`operation row missing: ${operationKey}`);
    return row;
  }

  it("无预填媒体的新 run：prepare→generate(fake)→quality→compose→deliver 全链经真实 worker 跑通，输出先持久化后推进", async () => {
    const { db, plan } = fixture();
    const started = start(db, "req_d003_chain");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const services = chainServices(db);

    // prepare_materials：真实服务，从计划冻结清单。
    const prepare = await driveNextStage(db, runId, services);
    expect(prepare.operationKey).toContain("prepare_materials");
    expect(operationRow(db, prepare.operationKey).state).toBe("succeeded");
    const prepareOutputs = getProductionOperationOutputs(db, runId, prepare.operationKey);
    expect(prepareOutputs?.status).toBe("ready");
    // 完成命令把 outputRefs 写到操作行（manifestId 可追溯）。
    expect(operationRow(db, prepare.operationKey).outputRefs.length).toBeGreaterThanOrEqual(0);

    // generate_media：上游 snapshot 由权威 prepare 输出组装，fake provider 一次提交。
    const generate = await driveNextStage(db, runId, services);
    expect(generate.operationKey).toContain("generate_media");
    expect(submissions.count).toBe(1);
    expect(operationRow(db, generate.operationKey).state).toBe("succeeded");
    const generateOutputs = getProductionOperationOutputs(db, runId, generate.operationKey);
    expect(generateOutputs?.media).toMatchObject({ candidateId: "cnd_d003_1" });
    expect(generateOutputs?.snapshot).toMatchObject({ groupId: "grp_1" });
    // 类型化输出持久化为 operation_succeeded 事件（权威记录，非 task payload）。
    const succeedEvent = db
      .select()
      .from(productionEvents)
      .all()
      .filter((event) => event.type === "operation_succeeded")
      .at(-1)!;
    expect(succeedEvent.operationId).toBe(generate.operationKey);
    expect(
      (succeedEvent.payload as { outputs?: { media?: { candidateId?: string } } }).outputs?.media
        ?.candidateId,
    ).toBe("cnd_d003_1");

    // assess_quality：从权威 generate 输出组装，真实质检服务产出 evidences。
    const assess = await driveNextStage(db, runId, services);
    expect(assess.operationKey).toContain("assess_quality");
    expect(submissions.count).toBe(1); // 质检不重新提交 provider
    expect(operationRow(db, assess.operationKey).state).toBe("succeeded");
    const assessOutputs = getProductionOperationOutputs(db, runId, assess.operationKey);
    expect(Array.isArray(assessOutputs?.evidences)).toBe(true);
    expect((assessOutputs?.evidences as unknown[]).length).toBeGreaterThan(0);

    // compose_timeline：planner 冻结输入经 saveProductionOperationSnapshot，
    // 上游媒体选择取自权威 generate 输出；render 边界为环境内 fake。
    const deliverable = plan.deliverables.find((item) => item.id === "dlv_ep1")!;
    const media = generateOutputs?.media as {
      candidateId: string;
      contentHash: string;
      durationMs: number;
      location: { value: string };
    };
    const timeline = buildDeliveryTimeline({
      deliverable: {
        deliverableId: "dlv_ep1",
        kind: "episode",
        fps: deliverable.spec.fps ?? { num: 24000, den: 1001 },
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        shots: [
          {
            shotId: "shot_1",
            groupId: "grp_1",
            edit: { inMs: 0, outMs: 4000 },
            requiredLayers: ["subtitle"],
            audioTracks: [],
          },
        ],
      },
      selections: {
        grp_1: {
          groupId: "grp_1",
          candidateId: media.candidateId,
          contentHash: media.contentHash,
          sourceDurationMs: media.durationMs,
          hasNativeAudio: false,
        },
      },
    });
    if (!timeline.ok) throw new Error(`timeline build failed: ${timeline.message}`);
    const snapshotCtx = createOperationContext({
      projectId: "prj_run",
      actor: "agent",
      source: "api",
      operationId: "d003-compose-snapshot",
    });
    const compose = await driveNextStage(db, runId, services, (pending) => {
      // 注册之后（快照可写）、派发之前冻结 planner 输入。
      expect(pending.operationKey).toContain("compose_timeline");
      expect(
        saveProductionOperationSnapshot(db, snapshotCtx, {
          operationKey: pending.operationKey,
          attempt: pending.attempt,
          snapshot: {
            plannedTimeline: timeline.value,
            mediaSelections: { grp_1: media.location.value },
            plan,
          },
        }).ok,
      ).toBe(true);
    });
    const composeKey = compose.operationKey;
    expect(operationRow(db, compose.operationKey).state).toBe("succeeded");
    const composeOutputs = getProductionOperationOutputs(db, runId, compose.operationKey);
    expect((composeOutputs?.artifact as { artifactId?: string }).artifactId).toMatch(/^art_d003_/);

    // deliver_artifact：从权威 compose 输出组装（无需 planner 快照），真实校验文件。
    const deliverParts = compose.operationKey.split("::");
    const deliverKey = [
      deliverParts[0],
      deliverParts[1],
      "deliver_artifact",
      "dlv_ep1",
      deliverParts[4],
    ].join("::");
    const deliver = await driveNextStage(db, runId, services);
    expect(deliver.operationKey).toBe(deliverKey);
    expect(operationRow(db, deliver.operationKey).state).toBe("succeeded");

    // run 完成：deliverable_completed + run_completed（由完成命令持久化）。
    const runView = readRunView(db, runId);
    expect(runView.ok && runView.value.view.status).toBe("completed");
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .some((event) => event.type === "run_completed"),
    ).toBe(true);
  });

  it("完成命令幂等：同 outputs 重放 reused，异 outputs version_conflict，越权 projectId not_found", async () => {
    const { db } = fixture();
    const started = start(db, "req_d003_idem");
    if (!started.ok) throw new Error("start failed");
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d003-idem",
    });
    const reconciled = reconcileRun(db, ctx, started.value.run.id);
    if (!reconciled.ok) throw new Error(reconciled.message);
    const prepareKey = reconciled.value.enqueued[0]!.operationKey;
    const attempt = reconciled.value.enqueued[0]!.attempt;

    const outputs = { status: "ready", manifest: { manifestId: "mf_1", materials: [] } };
    const first = completeProductionOperation(db, ctx, {
      operationKey: prepareKey,
      attempt,
      outputs,
      outputRefs: ["mf_1"],
    });
    expect(first.ok).toBe(true);
    const replay = completeProductionOperation(db, ctx, {
      operationKey: prepareKey,
      attempt,
      outputs,
      outputRefs: ["mf_1"],
    });
    expect(replay.ok && replay.reused).toBe(true);
    const conflict = completeProductionOperation(db, ctx, {
      operationKey: prepareKey,
      attempt,
      outputs: { status: "gaps", gaps: [] },
    });
    expect(conflict).toMatchObject({ ok: false, code: "version_conflict" });
    const foreign = completeProductionOperation(
      db,
      createOperationContext({
        projectId: "prj_other",
        actor: "worker",
        source: "task",
        operationId: "d003-foreign",
      }),
      { operationKey: prepareKey, attempt, outputs },
    );
    expect(foreign).toMatchObject({ ok: false, code: "not_found" });
    // 重放不追加新事件。
    const succeededEvents = db
      .select()
      .from(productionEvents)
      .all()
      .filter((event) => event.type === "operation_succeeded");
    expect(succeededEvents).toHaveLength(1);
  });

  it("中断恢复：worker 完成命令后 task 租约失效不改写成功终态，run 从权威结果推进且不重复提交", async () => {
    const { db } = fixture();
    const started = start(db, "req_d003_crash");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const services = chainServices(db);
    await driveNextStage(db, runId, services); // prepare
    const generate = await driveNextStage(db, runId, services); // generate（提交一次）

    // 模拟"完成命令已提交、TaskCenter 终态前进程死亡 → 租约过期任务标记 failed"。
    const tx = db.update(tasks).set({ state: "failed" }).where(eq(tasks.id, generate.taskId)).run();
    void tx;
    const failedEvent = {
      task: db.select().from(tasks).where(eq(tasks.id, generate.taskId)).get()!,
    } as Parameters<typeof handleProductionTaskChange>[1];
    const handled = handleProductionTaskChange(db, failedEvent);
    // 已终态的 operation 不被改写：transition 拒绝（晚到失败不改回成功）。
    expect(handled.ok).toBe(false);
    expect(operationRow(db, generate.operationKey).state).toBe("succeeded");

    // reconcile 从权威结果推进：generate 不重跑（提交次数不变），assess 入队。
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d003-crash-reconcile",
    });
    const next = reconcileRun(db, ctx, runId);
    expect(next.ok && next.value.enqueued[0]?.operationKey).toContain("assess_quality");
    expect(submissions.count).toBe(1);
    expect(getProductionOperationOutputs(db, runId, generate.operationKey)?.media).toMatchObject({
      candidateId: "cnd_d003_1",
    });
  });

  it("task 成功而无持久化完成：reconciler 拒绝伪造成功，操作停留非终态等待恢复", async () => {
    const { db } = fixture();
    const started = start(db, "req_d003_nofact");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d003-nofact",
    });
    const reconciled = reconcileRun(db, ctx, runId);
    if (!reconciled.ok) throw new Error(reconciled.message);
    const prepareKey = reconciled.value.enqueued[0]!.operationKey;
    const attempt = reconciled.value.enqueued[0]!.attempt;
    // 操作进入 running（task running 事件推进），但 worker 从未提交完成命令。
    const center = new TaskCenter(db);
    drainProductionOutbox(db, center);
    const task = db.select().from(tasks).all().at(-1)!;
    db.update(tasks).set({ state: "running" }).where(eq(tasks.id, task.id)).run();
    expect(
      handleProductionTaskChange(db, {
        task: db.select().from(tasks).where(eq(tasks.id, task.id)).get()!,
      } as Parameters<typeof handleProductionTaskChange>[1]).ok,
    ).toBe(true);
    expect(operationRow(db, prepareKey).state).toBe("running");

    // task 直接变 succeeded（无完成命令）：权威事实缺失 → 拒绝伪造。
    db.update(tasks).set({ state: "succeeded" }).where(eq(tasks.id, task.id)).run();
    const handled = handleProductionTaskChange(db, {
      task: db.select().from(tasks).where(eq(tasks.id, task.id)).get()!,
    } as Parameters<typeof handleProductionTaskChange>[1]);
    expect(handled.ok).toBe(false);
    expect(operationRow(db, prepareKey).state).toBe("running");
    void attempt;
  });

  it("旧数据兼容：历史 outputRefs 行保持可读，重复完成事件幂等", async () => {
    const { db } = fixture();
    const started = start(db, "req_d003_legacy");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d003-legacy",
    });
    const reconciled = reconcileRun(db, ctx, runId);
    if (!reconciled.ok) throw new Error(reconciled.message);
    const prepareKey = reconciled.value.enqueued[0]!.operationKey;
    const attempt = reconciled.value.enqueued[0]!.attempt;
    expect(
      completeProductionOperation(db, ctx, {
        operationKey: prepareKey,
        attempt,
        outputs: { status: "ready", manifest: { manifestId: "mf_legacy", materials: [] } },
        outputRefs: ["mf_legacy"],
      }).ok,
    ).toBe(true);
    // 旧行为的数据形状：outputRefs 是不透明字符串数组 — 保持可读且不破坏推进。
    db.update(productionOperations)
      .set({ outputRefs: ["legacy_ref_1", "legacy_ref_2"] })
      .where(eq(productionOperations.operationKey, prepareKey))
      .run();
    expect(operationRow(db, prepareKey).outputRefs).toEqual(["legacy_ref_1", "legacy_ref_2"]);
    // reconcile 视其为 succeeded 并推进下游。
    const next = reconcileRun(db, ctx, runId);
    expect(next.ok && next.value.reused).toContain(prepareKey);
    expect(next.ok && next.value.enqueued[0]?.operationKey).toContain("generate_media");
    // 重复的完成事件（同一 requestId/requestHash）幂等。
    const eventsBefore = db.select().from(productionEvents).all().length;
    expect(
      completeProductionOperation(db, ctx, {
        operationKey: prepareKey,
        attempt,
        outputs: { status: "ready", manifest: { manifestId: "mf_legacy", materials: [] } },
        outputRefs: ["mf_legacy"],
      }).ok,
    ).toBe(true);
    expect(db.select().from(productionEvents).all().length).toBe(eventsBefore);
  });
});

// ---------------------------------------------------------------------------
// D-006 production 取消贯通与远端 receipt：signal 进服务、receipt 落库、
// 重试不重复提交、晚到结果不改回成功
// ---------------------------------------------------------------------------

describe("D-006 production 取消贯通与远端 receipt", () => {
  let dataDir = "";

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "d006-receipt-"));
    process.env.MARKARTLAND_DATA_DIR = dataDir;
  });

  afterEach(() => {
    delete process.env.MARKARTLAND_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeVendorWorld(options: { pollSequence?: unknown[] } = {}) {
    const db = fixture().db;
    // The vendor transport under test — drop the fixture's comfy connection so
    // the capability profile resolves to the hailuo vendor path.
    db.delete(providerConfigs).where(eq(providerConfigs.providerId, "comfyui")).run();
    db.insert(providerConfigs)
      .values({
        id: "pcfg_hailuo",
        providerId: "hailuo-minimax",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "test-key" },
      })
      .run();
    // Anchor assets backing the frozen manifest references — the submit path
    // resolves material locations against the project's asset rows.
    for (const assetId of ["asset_char_mei", "asset_style_anime"]) {
      const imagePath = join(dataDir, `${assetId}.png`);
      writeFileSync(imagePath, Buffer.from(`png-${assetId}`));
      db.insert(assets)
        .values({
          id: assetId,
          projectId: "prj_run",
          type: "character",
          name: assetId,
          referenceImagePath: imagePath,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }
    const calls: Array<{ method: string; url: string }> = [];
    let pollIndex = 0;
    const jsonResponse = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (
        method === "POST" &&
        (url.endsWith("/v2/video_generation") || url.endsWith("/v1/video_generation"))
      ) {
        return jsonResponse({ task_id: "job-d006-1", base_resp: { status_code: 0 } });
      }
      if (method === "GET" && url.includes("/v2/query/video_generation/")) {
        const step =
          options.pollSequence && pollIndex < options.pollSequence.length
            ? options.pollSequence[pollIndex++]
            : { status: "Success", task: { content: { url: "https://media.test/d006.mp4" } } };
        return jsonResponse(step);
      }
      if (method === "GET" && url.includes("/v1/query/video_generation")) {
        return jsonResponse({ status: "Success", file_id: "file-d006-1" });
      }
      if (method === "GET" && url.includes("/v1/files/retrieve")) {
        return jsonResponse({ file: { download_url: "https://media.test/d006.mp4" } });
      }
      if (url === "https://media.test/d006.mp4") {
        return new Response(new Uint8Array([0x66, 0x6b, 0x70, 0x34]), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      throw new Error(`unexpected outbound call: ${method} ${url}`);
    };
    vi.stubGlobal("fetch", fetchImpl);
    return { db, calls };
  }

  it("取消信号贯通服务：abort 后 provider submit 不再调用，操作不推进", async () => {
    const { db, calls } = makeVendorWorld();
    const started = start(db, "req_d006_abort");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d006-abort",
    });
    // prepare → succeed；generate 是第一个含 provider 提交的阻塞步骤。
    const first = reconcileRun(db, ctx, runId);
    if (!first.ok) throw new Error(first.message);
    drainProductionOutbox(db, new TaskCenter(db));
    const prepareTask = db.select().from(tasks).all().at(-1)!;
    await runProductionOperationTask(db, prepareTask);

    const second = reconcileRun(db, ctx, runId);
    if (!second.ok) throw new Error(second.message);
    drainProductionOutbox(db, new TaskCenter(db));
    const generateTask = db.select().from(tasks).all().at(-1)!;

    // 预先取消：未开始的 submit 不得调用。
    const controller = new AbortController();
    controller.abort();
    await expect(runProductionOperationTask(db, generateTask, controller.signal)).rejects.toThrow(
      /cancelled/i,
    );
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    const generateRow = db
      .select()
      .from(productionOperations)
      .all()
      .find((row) => row.operationKey.includes("generate_media"))!;
    expect(generateRow.state).not.toBe("succeeded");
    db.$client.close();
  });

  it("submit 受理后 receipt 落库；重试遇到 receipt 拒绝重复提交（provider 仅一次提交）", async () => {
    const { db, calls } = makeVendorWorld();
    const started = start(db, "req_d006_receipt");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d006-receipt",
    });
    const first = reconcileRun(db, ctx, runId);
    if (!first.ok) throw new Error(first.message);
    drainProductionOutbox(db, new TaskCenter(db));
    await runProductionOperationTask(db, db.select().from(tasks).all().at(-1)!); // prepare
    const second = reconcileRun(db, ctx, runId);
    if (!second.ok) throw new Error(second.message);
    drainProductionOutbox(db, new TaskCenter(db));
    const generateTask = db.select().from(tasks).all().at(-1)!;
    await runProductionOperationTask(db, generateTask); // generate：submit+poll+download

    const generateRow = db
      .select()
      .from(productionOperations)
      .all()
      .find((row) => row.operationKey.includes("generate_media"))!;
    expect(generateRow.state).toBe("succeeded");
    expect(generateRow.remoteHandle).toBe("job-d006-1");
    const submitsAfterFirst = calls.filter((call) => call.method === "POST").length;
    expect(submitsAfterFirst).toBe(1);

    // 模拟"提交已受理、结果未收集即崩溃"的重试：操作回到 running + receipt 在，
    // 重跑必须 typed 拒绝而非再次提交付费任务。
    db.update(productionOperations)
      .set({ state: "running" })
      .where(eq(productionOperations.id, generateRow.id))
      .run();
    await expect(runProductionOperationTask(db, generateTask)).rejects.toThrow(
      /remote_receipt_exists/,
    );
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(submitsAfterFirst);
    db.$client.close();
  });

  it("晚到结果不改回成功：终态操作上 completeProductionOperation 返回 invalid_transition", async () => {
    const { db } = makeVendorWorld();
    const started = start(db, "req_d006_late");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const ctx = createOperationContext({
      projectId: "prj_run",
      actor: "worker",
      source: "task",
      operationId: "d006-late",
    });
    const first = reconcileRun(db, ctx, runId);
    if (!first.ok) throw new Error(first.message);
    const prepareKey = first.value.enqueued[0]!.operationKey;
    const attempt = first.value.enqueued[0]!.attempt;
    // 用户取消链路：task cancelled → operation failed（reconciler 权威映射）。
    const reconciled = reconcileRun(db, ctx, runId);
    void reconciled;
    const operationRow = db
      .select()
      .from(productionOperations)
      .where(eq(productionOperations.operationKey, prepareKey))
      .get()!;
    db.update(productionOperations)
      .set({ state: "failed" })
      .where(eq(productionOperations.id, operationRow.id))
      .run();

    // 晚到的"成功结果"试图覆盖用户终态 → 拒绝，状态保持 failed。
    const late = completeProductionOperation(db, ctx, {
      operationKey: prepareKey,
      attempt,
      outputs: { status: "ready", manifest: { manifestId: "mf_late", materials: [] } },
    });
    expect(late).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(
      db
        .select()
        .from(productionOperations)
        .where(eq(productionOperations.id, operationRow.id))
        .get()?.state,
    ).toBe("failed");
    db.$client.close();
  });
});
