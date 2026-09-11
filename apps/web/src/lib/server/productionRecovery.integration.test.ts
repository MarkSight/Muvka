import { join } from "node:path";
import { createDb, productionEvents, productionRuns, runMigrations } from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  completeProductionOperation,
  groupOperationKey,
  registerOperation,
  saveProductionOperationSnapshot,
  transitionOperation,
} from "./dataObjects/productionRunCommands";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(productionRuns)
    .values({
      id: "run_recovery",
      projectId: "project_recovery",
      scenario: "comic_drama",
      planId: "plan_recovery",
      planRevision: 1,
      status: "running",
      executionMode: "auto",
      expectedDeliverables: [],
      requestId: "start",
      requestHash: "start",
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const run = db.select().from(productionRuns).get()!;
  const key = groupOperationKey({
    runId: run.id,
    planRevision: 1,
    groupId: "group",
    mode: "text",
    operationType: "generate_media",
  });
  const registered = registerOperation(db, run, { operationKey: key });
  if (!registered.ok) throw new Error(registered.message);
  return { db, run, record: registered.value.record };
}

describe("durable operation recovery", () => {
  it("freezes an operation snapshot across retries and rejects replacement", () => {
    const { db, run, record } = fixture();
    const ctx = {
      projectId: run.projectId,
      actor: "worker" as const,
      source: "task" as const,
      operationId: "snapshot",
    };
    const input = {
      operationKey: record.operationKey,
      attempt: 1,
      snapshot: { planRef: { planId: run.planId, revision: run.planRevision }, prompt: "frozen" },
    };
    expect(saveProductionOperationSnapshot(db, ctx, input).ok).toBe(true);
    expect(saveProductionOperationSnapshot(db, ctx, input).ok).toBe(true);
    expect(
      saveProductionOperationSnapshot(db, ctx, { ...input, snapshot: { prompt: "changed" } }).ok,
    ).toBe(false);
  });
  it("persists outputs once and rejects conflicting replay content", () => {
    const { db, run, record } = fixture();
    const ctx = {
      projectId: run.projectId,
      actor: "worker" as const,
      source: "task" as const,
      operationId: "outputs",
    };
    const input = {
      operationKey: record.operationKey,
      attempt: 1,
      outputs: { candidateId: "candidate" },
      outputRefs: ["candidate"],
    };
    expect(completeProductionOperation(db, ctx, input).ok).toBe(true);
    expect(completeProductionOperation(db, ctx, input).ok).toBe(true);
    expect(
      completeProductionOperation(db, ctx, { ...input, outputs: { candidateId: "other" } }).ok,
    ).toBe(false);
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "operation_succeeded"),
    ).toHaveLength(1);
  });
  it("deduplicates repeated completion events", () => {
    const { db, run, record } = fixture();
    for (let n = 0; n < 2; n++) {
      expect(
        transitionOperation(db, run.id, run.projectId, record.operationKey, 1, "succeeded", {
          outputRefs: ["candidate"],
        }).ok,
      ).toBe(true);
    }
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((e) => e.type === "operation_succeeded"),
    ).toHaveLength(1);
  });
  it("preserves successful outputs when a late failure arrives", () => {
    const { db, run, record } = fixture();
    transitionOperation(db, run.id, run.projectId, record.operationKey, 1, "succeeded", {
      outputRefs: ["candidate"],
    });
    expect(
      transitionOperation(db, run.id, run.projectId, record.operationKey, 1, "failed").ok,
    ).toBe(false);
  });
  it("rejects a callback from a different project", () => {
    const { db, run, record } = fixture();
    expect(
      transitionOperation(db, run.id, "other-project", record.operationKey, 1, "succeeded").ok,
    ).toBe(false);
  });
  it("rejects a duplicate completion carrying different outputs", () => {
    const { db, run, record } = fixture();
    transitionOperation(db, run.id, run.projectId, record.operationKey, 1, "succeeded", {
      outputRefs: ["candidate"],
    });
    expect(
      transitionOperation(db, run.id, run.projectId, record.operationKey, 1, "succeeded", {
        outputRefs: ["replacement"],
      }).ok,
    ).toBe(false);
  });
});
