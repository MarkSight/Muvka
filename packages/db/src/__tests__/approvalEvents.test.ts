import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_EVENT_STATUSES,
  aggregateApprovalEvents,
  approvalEvents,
  createDb,
  runMigrations,
} from "../index.js";

const baseEvent = {
  id: "evt_requested",
  requestId: "req_1",
  projectId: "project_1",
  sessionId: "session_1",
  turnId: "turn_1",
  toolCallId: "tool_call_1",
  toolName: "write_project_state",
  toolArgsHash: "args_hash",
  status: "requested" as const,
  expiresAt: 2_000,
  policyVersion: "approval-v1",
  signature: "sig_requested",
  actor: "system" as const,
  reason: "needs_user_approval",
  createdAt: 1_000,
};

describe("approval events", () => {
  it("creates approval event storage through migrations and inserts every status", () => {
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    for (const [index, status] of APPROVAL_EVENT_STATUSES.entries()) {
      db.insert(approvalEvents)
        .values({
          ...baseEvent,
          id: `evt_${status}`,
          requestId: `req_${status}`,
          status,
          signature: `sig_${status}`,
          actor: status === "approved" || status === "denied" ? "user" : "system",
          createdAt: 1_000 + index,
        })
        .run();
    }

    expect(
      db
        .select()
        .from(approvalEvents)
        .all()
        .map((event) => event.status),
    ).toEqual(APPROVAL_EVENT_STATUSES);
  });

  it("aggregates requested approved denied expired and invalidated states", () => {
    expect(aggregateApprovalEvents([{ ...baseEvent }], { now: 1_500 })).toMatchObject({
      status: "requested",
      requestId: "req_1",
    });
    expect(
      aggregateApprovalEvents(
        [
          { ...baseEvent },
          { ...baseEvent, id: "evt_approved", status: "approved", signature: "sig_approved" },
        ],
        { now: 1_500 },
      ),
    ).toMatchObject({ status: "approved" });
    expect(
      aggregateApprovalEvents(
        [
          { ...baseEvent },
          { ...baseEvent, id: "evt_denied", status: "denied", signature: "sig_denied" },
        ],
        { now: 1_500 },
      ),
    ).toMatchObject({ status: "denied" });
    expect(aggregateApprovalEvents([{ ...baseEvent }], { now: 2_001 })).toMatchObject({
      status: "expired",
      reason: "approval_expired",
    });
    expect(
      aggregateApprovalEvents(
        [
          { ...baseEvent },
          {
            ...baseEvent,
            id: "evt_invalidated",
            status: "invalidated",
            signature: "sig_invalidated",
          },
        ],
        { now: 1_500 },
      ),
    ).toMatchObject({ status: "invalidated" });
  });

  it("keeps append-only evidence when an approval is invalidated", () => {
    const events = [
      { ...baseEvent },
      {
        ...baseEvent,
        id: "evt_approved",
        status: "approved" as const,
        signature: "sig_approved",
        createdAt: 1_001,
      },
      {
        ...baseEvent,
        id: "evt_invalidated",
        status: "invalidated" as const,
        signature: "sig_invalidated",
        createdAt: 1_002,
      },
    ];

    const aggregate = aggregateApprovalEvents(events, { now: 1_500 });

    expect(aggregate.status).toBe("invalidated");
    expect(aggregate.eventIds).toEqual(["evt_requested", "evt_approved", "evt_invalidated"]);
    expect(events.map((event) => event.status)).toEqual(["requested", "approved", "invalidated"]);
  });

  it("rejects duplicate idempotency keys without overwriting the original event", () => {
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    db.insert(approvalEvents).values(baseEvent).run();
    expect(() =>
      db
        .insert(approvalEvents)
        .values({ ...baseEvent, id: "evt_duplicate_same_signature" })
        .run(),
    ).toThrow();

    expect(
      db.select().from(approvalEvents).where(eq(approvalEvents.requestId, "req_1")).all(),
    ).toHaveLength(1);
  });

  it("regression: DB 层 CHECK 约束拒绝非法 status/actor（20260706-schema压平：约束从迁移归口到 schema）", () => {
    // status/actor 的 CHECK 约束原先只存在于迁移 0017；压平后必须由 schema.ts
    // 声明并保留在 baseline 里。断言 DB 层确实拒绝越界枚举值（不只靠 app zod）。
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));
    expect(() =>
      db
        .insert(approvalEvents)
        .values({ ...baseEvent, id: "evt_bad_status", status: "bogus" as never })
        .run(),
    ).toThrow();
    expect(() =>
      db
        .insert(approvalEvents)
        .values({ ...baseEvent, id: "evt_bad_actor", actor: "robot" as never })
        .run(),
    ).toThrow();
  });
});
