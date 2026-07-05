import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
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

  it("migrates an existing database without changing old agent sessions", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        messages TEXT NOT NULL,
        transcript TEXT NOT NULL,
        chunks TEXT NOT NULL,
        model TEXT NOT NULL,
        title TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agent_sessions VALUES (
        'session-1',
        'project-1',
        'system',
        '[{"role":"user","content":"legacy"}]',
        '{"version":1,"messages":[],"pendingUserQuestion":null,"turn":null,"revision":0}',
        '[]',
        '',
        'Legacy',
        0,
        1,
        1,
        1
      );
    `);

    const migration = readFileSync(
      new URL("../../drizzle/0017_approval_events.sql", import.meta.url),
      "utf8",
    );
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement);
    }

    expect(
      sqlite.prepare("SELECT id, transcript FROM agent_sessions WHERE id = ?").get("session-1"),
    ).toEqual({
      id: "session-1",
      transcript: '{"version":1,"messages":[],"pendingUserQuestion":null,"turn":null,"revision":0}',
    });
    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'approval_events'")
        .get(),
    ).toEqual({ name: "approval_events" });
  });
});
