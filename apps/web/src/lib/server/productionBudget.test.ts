import { join } from "node:path";
import { createDb, productionBudgetEvents, productionRuns, runMigrations } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { createOperationContext } from "./dataObjects/contracts";
import {
  authorizeBudget,
  availableBudget,
  releaseBudget,
  reserveBudget,
  reverseBudget,
  settleBudget,
} from "./productionBudget";
import { readRunView } from "./productionRunReadModel";

const migrationsFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.insert(productionRuns)
    .values({
      id: "run_budget",
      projectId: "project_budget",
      scenario: "comic_drama",
      planId: "plan_budget",
      planRevision: 1,
      status: "running",
      executionMode: "auto",
      expectedDeliverables: [],
      requestId: "start_budget",
      requestHash: "hash_budget",
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const context = createOperationContext({
    projectId: "project_budget",
    actor: "system",
    source: "recovery",
    operationId: "budget-test",
  });
  return { db, context };
}

describe("production budget commands", () => {
  it("authorizes, reserves, settles and reports available budget", () => {
    const { db, context } = fixture();
    expect(
      authorizeBudget(db, context, {
        runId: "run_budget",
        eventKey: "auth_1",
        currency: "CNY",
        amount: 500,
      }).ok,
    ).toBe(true);
    expect(
      reserveBudget(db, context, {
        runId: "run_budget",
        eventKey: "reserve_1",
        operationKey: "op_1",
        attempt: 1,
        currency: "CNY",
        amount: 200,
      }).ok,
    ).toBe(true);
    const settled = settleBudget(db, context, {
      runId: "run_budget",
      eventKey: "actual_1",
      operationKey: "op_1",
      attempt: 1,
      currency: "CNY",
      amount: 120,
    });
    expect(settled.ok).toBe(true);
    const available = availableBudget(db, context, "run_budget");
    expect(available).toMatchObject({
      ok: true,
      value: { availableMinor: 300, view: { reservedMinor: 80, actualMinor: 120 } },
    });
  });

  it("replays a voucher by eventKey and rejects a conflicting body", () => {
    const { db, context } = fixture();
    expect(
      authorizeBudget(db, context, {
        runId: "run_budget",
        eventKey: "auth_replay",
        currency: "CNY",
        amount: 500,
      }).ok,
    ).toBe(true);
    const input = {
      runId: "run_budget",
      eventKey: "reserve_same",
      operationKey: "op_1",
      attempt: 1,
      currency: "CNY",
      amount: 100 as const,
    };
    const first = reserveBudget(db, context, input);
    const replay = reserveBudget(db, context, input);
    expect(replay).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(productionBudgetEvents).all()).toHaveLength(2);
    const conflict = reserveBudget(db, context, { ...input, amount: 101 });
    expect(conflict).toMatchObject({ ok: false, code: "version_conflict" });
    expect(first.ok).toBe(true);
  });

  it("fails closed for unknown amounts with a hard cap and keeps them occupied", () => {
    const { db, context } = fixture();
    expect(
      authorizeBudget(db, context, {
        runId: "run_budget",
        eventKey: "auth_unknown",
        currency: "CNY",
        amount: "unknown",
      }).ok,
    ).toBe(true);
    const blocked = reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_unknown",
      operationKey: "op_unknown",
      attempt: 1,
      currency: "CNY",
      amount: "unknown",
      hardCapMinor: 500,
    });
    expect(blocked).toMatchObject({
      ok: false,
      code: "invalid_transition",
      details: { reason: "out_of_range" },
    });
    const accepted = reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_unknown_2",
      operationKey: "op_unknown",
      attempt: 1,
      currency: "CNY",
      amount: "unknown",
    });
    expect(accepted.ok).toBe(true);
    expect(availableBudget(db, context, "run_budget")).toMatchObject({
      ok: true,
      value: { availableMinor: null, view: { hasUnknownAmount: true } },
    });
  });

  it("requires persisted authorization and never lets an omitted cap enlarge it", () => {
    const { db, context } = fixture();
    const unauthorized = reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_before_auth",
      operationKey: "op",
      attempt: 1,
      currency: "CNY",
      amount: 1,
    });
    expect(unauthorized).toMatchObject({
      ok: false,
      code: "invalid_transition",
      details: { reason: "authorization_required" },
    });

    authorizeBudget(db, context, {
      runId: "run_budget",
      eventKey: "auth_cap",
      currency: "CNY",
      amount: 100,
    });
    const tooWide = reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_too_wide",
      operationKey: "op",
      attempt: 1,
      currency: "CNY",
      amount: 101,
    });
    expect(tooWide).toMatchObject({ ok: false, code: "invalid_transition" });
    const withinPersistedCap = reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_within_auth",
      operationKey: "op",
      attempt: 1,
      currency: "CNY",
      amount: 100,
    });
    expect(withinPersistedCap.ok).toBe(true);
  });

  it("replays same-millisecond vouchers in durable insertion order", () => {
    const { db, context } = fixture();
    const base = {
      projectId: "project_budget",
      runId: "run_budget",
      currency: "CNY",
      quoteVersion: null,
      sourceId: null,
      reversalOf: null,
      createdAt: 10,
      amountUnknown: false,
    } as const;
    // The event keys/ids intentionally sort opposite to insertion order. A
    // late actual for attempt A must see A's prior release and leave B's
    // reservation open after a restart/read-model rebuild.
    db.insert(productionBudgetEvents)
      .values([
        {
          ...base,
          id: "z_inserted_first",
          eventKey: "z_reserve_a",
          operationKey: "op_a",
          attempt: 1,
          type: "reservation",
          amountMinor: 100,
        },
        {
          ...base,
          id: "a_inserted_second",
          eventKey: "a_release_a",
          operationKey: "op_a",
          attempt: 1,
          type: "release",
          amountMinor: 100,
        },
        {
          ...base,
          id: "b_inserted_third",
          eventKey: "b_reserve_b",
          operationKey: "op_b",
          attempt: 1,
          type: "reservation",
          amountMinor: 100,
        },
        {
          ...base,
          id: "c_inserted_fourth",
          eventKey: "c_actual_a",
          operationKey: "op_a",
          attempt: 1,
          type: "actual",
          amountMinor: 100,
        },
      ])
      .run();
    expect(availableBudget(db, context, "run_budget")).toMatchObject({
      ok: true,
      value: { view: { reservedMinor: 100, actualMinor: 100 } },
    });
    expect(readRunView(db, "run_budget")).toMatchObject({
      ok: true,
      value: { view: { budgetView: { reservedMinor: 100, actualMinor: 100 } } },
    });
  });

  it("releases and reverses immutable vouchers", () => {
    const { db, context } = fixture();
    authorizeBudget(db, context, {
      runId: "run_budget",
      eventKey: "auth_release",
      currency: "CNY",
      amount: 100,
    });
    reserveBudget(db, context, {
      runId: "run_budget",
      eventKey: "reserve_release",
      operationKey: "op_release",
      attempt: 1,
      currency: "CNY",
      amount: 100,
    });
    const released = releaseBudget(db, context, {
      runId: "run_budget",
      eventKey: "release_1",
      operationKey: "op_release",
      attempt: 1,
      currency: "CNY",
      amount: 100,
    });
    expect(released).toMatchObject({ ok: true, value: { view: { reservedMinor: 0 } } });
    const reversed = reverseBudget(db, context, {
      runId: "run_budget",
      eventKey: "release_undo",
      reversalOf: "release_1",
    });
    expect(reversed).toMatchObject({ ok: true, value: { view: { reservedMinor: 100 } } });
    expect(db.select().from(productionBudgetEvents).all()).toHaveLength(4);
  });
});
