/**
 * 审计回归：真实生产 worker、冻结请求编译、SQLite 与 generic HTTP transport。
 * 只替换 fetch 边界，媒体写入临时目录；不连接外部 provider。
 * @see docs/fixlog/2026-09-30-audit-media-production.md
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  eq,
  productionOperations,
  productionRuns,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { CreativePlanSchema, operationKeyString } from "@markartland/shared";
import { TaskCenter } from "@markartland/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comicDramaPlan } from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { createOperationContext } from "./dataObjects/contracts";
import { saveCreativePlan } from "./dataObjects/creativePlanCommands";
import { expectedOperationsForPlan, reconcileRun } from "./productionReconciler";
import { resolveProductionExecutionProfile } from "./productionWorkerServices";
import { runProductionOperationTask } from "./workers";

let dataRoot: string;
let originalDataRoot: string | undefined;
const databases: ReturnType<typeof createDb>[] = [];

function fixture() {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users)
    .values({ id: "user", name: "User", passwordHash: "fixture", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project", userId: "user", name: "Audit", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "config",
      providerId: "generic-video",
      userId: "user",
      enabled: true,
      inputValues: { baseUrl: "https://provider.test", apiKey: "fixture" },
      enabledModels: [],
    })
    .run();
  const plan = CreativePlanSchema.parse(comicDramaPlan({ projectId: "project", planId: "plan" }));
  const saved = saveCreativePlan(
    db,
    createOperationContext({
      projectId: "project",
      actor: "user",
      source: "api",
      operationId: "seed",
    }),
    { plan, requestId: "seed" },
  );
  if (!saved.ok) throw new Error(saved.message);
  const profile = { ...resolveProductionExecutionProfile(db, "project")!, modelId: "seedance-2-0" };
  const operationKey = `run::${saved.value.revision}::generate_media::group::input`;
  db.insert(productionRuns)
    .values({
      id: "run",
      projectId: "project",
      scenario: "comic_drama",
      planId: "plan",
      planRevision: saved.value.revision,
      requestId: "intent",
      requestHash: "hash",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(productionOperations)
    .values({
      id: "operation",
      projectId: "project",
      runId: "run",
      operationKey,
      attempt: 1,
      inputHash: "input",
      state: "running",
      snapshotRef: JSON.stringify({
        planRef: { planId: "plan", revision: saved.value.revision },
        profile,
        manifest: { manifestId: "manifest", materials: [] },
        slice: {
          goal: "A hero walks",
          shotIds: [],
          groupIds: [],
          anchorIds: [],
          factIds: [],
          contextNotes: "",
        },
      }),
      updatedAt: 1,
    })
    .run();
  const task = new TaskCenter(db, {}).create({
    projectId: "project",
    type: "production_operation",
    payload: { runId: "run", operationKey, attempt: 1 },
  });
  return {
    db,
    task,
    plan,
    revision: saved.value.revision,
    receipt: () =>
      db.select().from(productionOperations).where(eq(productionOperations.id, "operation")).get()!,
  };
}

describe("生产回执审计回归", () => {
  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), "audit-production-"));
    originalDataRoot = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const db of databases.splice(0)) db.$client.close();
    if (originalDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataRoot;
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it("regression: generic 回执先落库再查询，成功媒体正常交接（2026-09-30）", async () => {
    const { db, task, receipt } = fixture();
    let submits = 0;
    let receiptAtFirstPoll: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (init?.method === "POST") {
          submits++;
          return Response.json({ id: "receipt-success" });
        }
        if (String(input).includes("/tasks/")) {
          receiptAtFirstPoll = receipt().remoteHandle;
          return Response.json({ status: "succeeded", url: "https://media.test/result.mp4" });
        }
        return new Response(Buffer.from("fixture-mp4"), {
          headers: { "content-type": "video/mp4" },
        });
      }),
    );
    await runProductionOperationTask(db, task);
    expect(receiptAtFirstPoll).toBe("receipt-success");
    expect(receipt()).toMatchObject({ remoteHandle: "receipt-success", state: "succeeded" });
    expect(receipt().outputRefs.length).toBeGreaterThan(0);
    expect(submits).toBe(1);
  });

  it.each(["unknown", "receipt-write", "accepted-query"])(
    "regression: %s 中断及进程重跑不产生第二次提交（2026-09-30）",
    async (fault) => {
      const { db, task, receipt } = fixture();
      const controller = new AbortController();
      let submits = 0;
      if (fault === "receipt-write")
        db.$client.exec(
          "CREATE TRIGGER reject_receipt BEFORE UPDATE OF remote_handle ON production_operations WHEN NEW.remote_handle = 'receipt-fault' BEGIN SELECT RAISE(ABORT, 'fixture receipt write failure'); END",
        );
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (_input, init) => {
          if (init?.method === "POST") {
            submits++;
            if (fault === "unknown") throw new TypeError("response lost after acceptance");
            return Response.json({ id: "receipt-fault" });
          }
          controller.abort();
          return new Response("gateway unavailable", { status: 503 });
        }),
      );
      await expect(runProductionOperationTask(db, task, controller.signal)).rejects.toMatchObject({
        retry: { retry: false },
      });
      expect(receipt().remoteHandle).toBeTruthy();
      // 一个新 AbortSignal 代表进程恢复后的执行，不依赖本次内存观察者。
      await expect(
        runProductionOperationTask(db, task, new AbortController().signal),
      ).rejects.toThrow("remote_receipt_exists");
      expect(submits).toBe(1);
    },
  );

  it("明确 HTTP 400 未受理后可以重新尝试提交", async () => {
    const { db, task, receipt } = fixture();
    let submits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        submits++;
        return new Response("invalid", { status: 400 });
      }),
    );
    await expect(runProductionOperationTask(db, task)).rejects.toThrow(
      "production_operation_failed",
    );
    expect(receipt().remoteHandle).toBeNull();
    await expect(runProductionOperationTask(db, task)).rejects.toThrow(
      "production_operation_failed",
    );
    expect(submits).toBe(2);
  });

  it("regression: compensation 扫描不为已有回执的失败操作登记新 attempt（2026-09-30）", () => {
    const { db, plan, revision } = fixture();
    const deliverable = plan.deliverables.find((item) => item.id === "dlv_ep1")!;
    db.update(productionRuns)
      .set({ expectedDeliverables: [deliverable.id] })
      .run();
    const expected = expectedOperationsForPlan({
      runId: "run",
      planRevision: revision,
      groups: plan.groups.filter((group) =>
        group.shotIds.some((id) => deliverable.requiredShotIds.includes(id)),
      ),
      deliverables: [deliverable],
    });
    const generate = expected.find(
      (operation) => operation.key.operationType === "generate_media",
    )!;
    const key = operationKeyString(generate.key);
    db.update(productionOperations)
      .set({
        operationKey: key,
        inputHash: generate.key.inputHash,
        state: "failed",
        remoteHandle: "accepted-before-crash",
      })
      .where(eq(productionOperations.id, "operation"))
      .run();
    db.insert(productionOperations)
      .values({
        id: "prepare",
        projectId: "project",
        runId: "run",
        operationKey: generate.dependsOn[0]!,
        inputHash: "fixture",
        state: "succeeded",
        updatedAt: 1,
      })
      .run();
    const result = reconcileRun(
      db,
      createOperationContext({
        projectId: "project",
        actor: "system",
        source: "recovery",
        operationId: "compensation",
      }),
      "run",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.value.enqueued.some((operation) => operation.operationKey === key)).toBe(false);
    expect(result.value.blocked).toContainEqual({
      operationKey: key,
      reason: "remote_receipt_pending",
    });
    expect(
      db
        .select()
        .from(productionOperations)
        .all()
        .filter((operation) => operation.operationKey === key),
    ).toHaveLength(1);
  });
});
