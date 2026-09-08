import { join } from "node:path";
import { createDb, productionEvents, productionRuns, runMigrations } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { createOperationContext } from "./dataObjects/contracts";
import {
  readProductionDecision,
  requestProductionDecision,
  resolveRunDecision,
} from "./productionDecisions";

const migrationsFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.insert(productionRuns)
    .values({
      id: "run_decision",
      projectId: "project_decision",
      scenario: "comic_drama",
      planId: "plan_decision",
      planRevision: 2,
      status: "running",
      executionMode: "interactive",
      expectedDeliverables: [],
      requestId: "start_decision",
      requestHash: "hash_decision",
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const request = {
  runId: "run_decision",
  decisionId: "decision_style",
  kind: "style" as const,
  question: "Use the approved visual style?",
  snapshotHash: "snapshot_1",
  requestId: "decision_request_1",
};

describe("production decisions", () => {
  it("persists the request as a run event and projects it read-only", () => {
    const db = fixture();
    const context = createOperationContext({
      projectId: "project_decision",
      actor: "agent",
      source: "agent_tool",
      operationId: "agent-request",
    });
    const first = requestProductionDecision(db, context, request);
    expect(first).toMatchObject({
      ok: true,
      value: { decision: { status: "pending", decisionId: "decision_style" } },
    });
    const replay = requestProductionDecision(db, context, request);
    expect(replay).toMatchObject({ ok: true, reused: true });
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "decision_requested"),
    ).toHaveLength(1);
    expect(readProductionDecision(db, context, request.runId, request.decisionId)).toMatchObject({
      ok: true,
      value: { decision: { status: "pending" } },
    });
  });

  it("requires the authenticated user identity and rejects stale snapshots", () => {
    const db = fixture();
    const requestContext = createOperationContext({
      projectId: "project_decision",
      actor: "agent",
      source: "agent_tool",
      operationId: "agent-request",
    });
    requestProductionDecision(db, requestContext, request);
    const userContext = createOperationContext({
      projectId: "project_decision",
      actor: "user",
      source: "api",
      operationId: "user-resolve",
      authenticatedActorId: "usr_real",
    } as never);
    const forged = resolveRunDecision(db, userContext, {
      runId: request.runId,
      decisionId: request.decisionId,
      displayedSnapshotHash: request.snapshotHash,
      answer: { resolution: "approved", payload: {}, answeredBy: "usr_model", answeredAtMs: 10 },
    });
    expect(forged).toMatchObject({ ok: false, code: "invalid_transition" });
    const stale = resolveRunDecision(db, userContext, {
      runId: request.runId,
      decisionId: request.decisionId,
      displayedSnapshotHash: "old_snapshot",
      answer: { resolution: "approved", payload: {}, answeredBy: "usr_real", answeredAtMs: 11 },
    });
    expect(stale).toMatchObject({ ok: false, code: "version_conflict" });
  });

  it("resolves once, keeps the original request event, and replays the same confirmation", () => {
    const db = fixture();
    const requestContext = createOperationContext({
      projectId: "project_decision",
      actor: "agent",
      source: "agent_tool",
      operationId: "agent-request",
    });
    requestProductionDecision(db, requestContext, request);
    const userContext = createOperationContext({
      projectId: "project_decision",
      actor: "user",
      source: "api",
      operationId: "user-resolve",
    } as never);
    const input = {
      runId: request.runId,
      decisionId: request.decisionId,
      displayedSnapshotHash: request.snapshotHash,
      answer: {
        resolution: "cancelled" as const,
        payload: { note: "later" },
        answeredBy: "usr_real",
        answeredAtMs: 12,
      },
    };
    const first = resolveRunDecision(db, userContext, input, "usr_real");
    expect(first).toMatchObject({
      ok: true,
      value: { decision: { status: "resolved", answers: [{ resolution: "cancelled" }] } },
    });
    const replay = resolveRunDecision(db, userContext, input, "usr_real");
    expect(replay).toMatchObject({ ok: true, reused: true });
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "decision_requested"),
    ).toHaveLength(1);
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "decision_resolved"),
    ).toHaveLength(1);
    const second = resolveRunDecision(
      db,
      { ...userContext, operationId: "other-resolution" },
      input,
      "usr_real",
    );
    expect(second).toMatchObject({ ok: false, code: "version_conflict" });
  });
});
