import { aggregateApprovalEvents, approvalEvents, createDb, runMigrations } from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  ApprovalDecisionError,
  consumeApproval,
  createApprovalContext,
  decideApproval,
} from "./approvalHost";

async function requestedApproval() {
  const db = createDb(":memory:");
  runMigrations(db);
  const context = createApprovalContext(db);
  const event = await context.request!({
    projectId: "project-1",
    sessionId: "session-1",
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "write_project_state",
    toolArgs: { kind: "assets", action: "delete", data: { ids: ["asset-1"] } },
    toolArgsHash: "args-hash",
    policyVersion: "security-dangerous-v1",
  });
  return { db, event };
}

describe("Web approval host", () => {
  it("persists request, decision and one-shot consumption as append-only events", async () => {
    const { db, event } = await requestedApproval();
    const credential = decideApproval(db, event.requestId, "project-1", "approved", "user-1");
    expect(credential).toMatchObject({
      status: "approved",
      projectId: "project-1",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "call-1",
      toolArgsHash: "args-hash",
    });
    consumeApproval(db, credential);

    const events = db
      .select()
      .from(approvalEvents)
      .where(eq(approvalEvents.requestId, event.requestId))
      .all();
    expect(events.map((row) => row.status)).toEqual(["requested", "approved", "invalidated"]);
    expect(aggregateApprovalEvents(events, { now: Date.now() }).status).toBe("invalidated");
    expect(() => decideApproval(db, event.requestId, "project-1", "approved", "user-1")).toThrow(
      ApprovalDecisionError,
    );
  });

  it("rejects cross-project decisions without changing the event stream", async () => {
    const { db, event } = await requestedApproval();
    expect(() =>
      decideApproval(db, event.requestId, "project-2", "approved", "user-2"),
    ).toThrowError("approval_project_mismatch");
    expect(
      db.select().from(approvalEvents).where(eq(approvalEvents.requestId, event.requestId)).all(),
    ).toHaveLength(1);
  });

  it("persists denial and never yields an approved credential", async () => {
    const { db, event } = await requestedApproval();
    const credential = decideApproval(db, event.requestId, "project-1", "denied", "user-1");
    expect(credential.status).toBe("denied");
    expect(
      aggregateApprovalEvents(
        db.select().from(approvalEvents).where(eq(approvalEvents.requestId, event.requestId)).all(),
        { now: Date.now() },
      ).status,
    ).toBe("denied");
  });

  it("rejects a second decision after the first terminal decision", async () => {
    const { db, event } = await requestedApproval();
    decideApproval(db, event.requestId, "project-1", "approved", "user-1");

    expect(() => decideApproval(db, event.requestId, "project-1", "denied", "user-2")).toThrowError(
      "approval_approved",
    );
    expect(
      db.select().from(approvalEvents).where(eq(approvalEvents.requestId, event.requestId)).all(),
    ).toHaveLength(2);
  });

  it("persists an expired terminal event before rejecting a late decision", async () => {
    const { db, event } = await requestedApproval();
    db.update(approvalEvents)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(approvalEvents.requestId, event.requestId))
      .run();

    expect(() =>
      decideApproval(db, event.requestId, "project-1", "approved", "user-1"),
    ).toThrowError("approval_expired");
    expect(
      db
        .select()
        .from(approvalEvents)
        .where(eq(approvalEvents.requestId, event.requestId))
        .all()
        .map((row) => row.status),
    ).toEqual(["requested", "expired"]);
  });
});
