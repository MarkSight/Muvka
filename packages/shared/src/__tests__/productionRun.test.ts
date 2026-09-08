import { describe, expect, it } from "vitest";
import {
  type BudgetEvent,
  type OperationRecord,
  OperationTypeSchema,
  type RunDecision,
  RunEventSchema,
  RunStatusSchema,
  applyBudgetEvents,
  applyDecisionAnswer,
  checkBudgetHardCap,
  operationInputHash,
  operationKeyString,
  resolveOperationIdempotency,
  validateRunCommand,
} from "../productionRun.js";
import {
  PRODUCTION_SERVICE_KEYS,
  createProductionServices,
  isServiceWired,
} from "../productionServices.js";
import { assertTaskCreatable, taskCapability } from "../taskCapabilities.js";

// ---------------------------------------------------------------------------
// Operation identity — same input reuses, different input conflicts
// ---------------------------------------------------------------------------

describe("operation identity", () => {
  const spec = {
    runId: "run_1",
    planRevision: 4,
    targetId: "grp_1",
    operationType: "generate_media" as const,
    inputHash: "hash_aaa",
  };

  it("builds a stable deterministic key string", () => {
    expect(operationKeyString(spec)).toBe("run_1::4::generate_media::grp_1::hash_aaa");
    expect(operationInputHash({ a: 1, b: [2, 3] })).toBe(operationInputHash({ b: [2, 3], a: 1 }));
    expect(operationInputHash({ a: 1 })).not.toBe(operationInputHash({ a: 2 }));
  });

  it("reuses the record when the same logical operation succeeded with the same input", () => {
    const existing: OperationRecord = {
      operationKey: operationKeyString(spec),
      attempt: 1,
      state: "succeeded",
      inputHash: spec.inputHash,
      taskId: "task_1",
      remoteHandle: null,
      outputRefs: ["cand_1"],
      updatedAtMs: 1000,
    };
    expect(resolveOperationIdempotency({ incoming: spec, existing }).action).toBe("reuse");
  });

  it("conflicts when the same operation key arrives with different input", () => {
    const existing: OperationRecord = {
      operationKey: operationKeyString(spec),
      attempt: 1,
      state: "succeeded",
      inputHash: "hash_aaa",
      taskId: null,
      remoteHandle: null,
      outputRefs: ["cand_1"],
      updatedAtMs: 1000,
    };
    expect(
      resolveOperationIdempotency({
        incoming: { ...spec, inputHash: "hash_ddd" },
        existing,
      }),
    ).toEqual({ action: "conflict", reason: "input_mismatch" });
  });

  it("opens a new attempt after failure and on explicit regeneration", () => {
    const failed: OperationRecord = {
      operationKey: operationKeyString(spec),
      attempt: 1,
      state: "failed",
      inputHash: spec.inputHash,
      taskId: null,
      remoteHandle: null,
      outputRefs: [],
      updatedAtMs: 1000,
    };
    expect(resolveOperationIdempotency({ incoming: spec, existing: failed })).toEqual({
      action: "new_attempt",
      reason: "previous_failed",
    });
    expect(
      resolveOperationIdempotency({
        incoming: spec,
        existing: failed,
        userRequestedRegeneration: true,
      }),
    ).toEqual({
      action: "new_attempt",
      reason: "user_regenerate",
    });
    expect(resolveOperationIdempotency({ incoming: spec, existing: null })).toEqual({
      action: "new_attempt",
      reason: "no_record",
    });
  });
});

// ---------------------------------------------------------------------------
// Creative decisions — stale snapshots rejected, tool approvals excluded
// ---------------------------------------------------------------------------

function decision(overrides?: Partial<RunDecision>): RunDecision {
  return {
    decisionId: "dec_1",
    runId: "run_1",
    kind: "preview_approval",
    question: "样片是否通过？",
    snapshotHash: "snap_hash_1",
    status: "pending",
    answers: [],
    createdAtMs: 1757100000000,
    ...overrides,
  };
}

describe("run decisions", () => {
  const answer = {
    resolution: "approved" as const,
    payload: { note: "认可当前样片" },
    answeredBy: "user_7",
    answeredAtMs: 1757100001000,
  };

  it("resolves a pending decision whose displayed snapshot matches", () => {
    const result = applyDecisionAnswer({
      decision: decision(),
      answer,
      displayedSnapshotHash: "snap_hash_1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.decision.status).toBe("resolved");
      expect(result.value.decision.answers).toHaveLength(1);
    }
  });

  it("rejects an answer displayed against a stale snapshot", () => {
    const result = applyDecisionAnswer({
      decision: decision(),
      answer,
      displayedSnapshotHash: "snap_hash_OLD",
    });
    expect(result).toMatchObject({ ok: false, code: "stale_revision" });
  });

  it("never overwrites an already-resolved decision", () => {
    const resolved = decision({ status: "resolved", answers: [answer] });
    const lateAnswer = { ...answer, resolution: "cancelled" as const, answeredAtMs: 9999 };
    expect(
      applyDecisionAnswer({
        decision: resolved,
        answer: lateAnswer,
        displayedSnapshotHash: "snap_hash_1",
      }),
    ).toMatchObject({ ok: false, code: "stale_revision" });
  });

  it("keeps tool approval vocabulary out of creative decisions", () => {
    const toolAnswer = {
      ...answer,
      payload: { toolCallId: "call_9", approved: true },
    };
    expect(
      applyDecisionAnswer({
        decision: decision(),
        answer: toolAnswer,
        displayedSnapshotHash: "snap_hash_1",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

// ---------------------------------------------------------------------------
// Budget vouchers — append-only, corrections, unknown vs hard cap
// ---------------------------------------------------------------------------

function budgetEvent(overrides?: Partial<BudgetEvent>): BudgetEvent {
  return {
    eventKey: "bud_1",
    runId: "run_1",
    operationKey: null,
    attempt: null,
    type: "reservation",
    currency: "CNY",
    amount: 100,
    quoteVersion: null,
    sourceId: null,
    reversalOf: null,
    createdAtMs: 1757100000000,
    ...overrides,
  };
}

describe("budget vouchers", () => {
  it("folds reservations, actuals and releases into a view", () => {
    const view = applyBudgetEvents([
      budgetEvent({ eventKey: "b1", type: "authorization", amount: 500 }),
      budgetEvent({ eventKey: "b2", type: "reservation", amount: 200, operationKey: "op::1" }),
      budgetEvent({ eventKey: "b3", type: "actual", amount: 120, operationKey: "op::1" }),
      budgetEvent({ eventKey: "b4", type: "release", amount: 80 }),
    ]);
    expect(view).toMatchObject({
      currency: "CNY",
      authorizationMinor: 500,
      reservedMinor: 0,
      actualMinor: 120,
      releasedMinor: 80,
      hasUnknownAmount: false,
    });
  });

  it("keeps unlinked actuals from consuming reservations of other operations", () => {
    const view = applyBudgetEvents([
      budgetEvent({ eventKey: "b2", type: "reservation", amount: 200, operationKey: "op::1" }),
      budgetEvent({ eventKey: "b3", type: "actual", amount: 120, operationKey: "op::2" }),
    ]);
    expect(view.reservedMinor).toBe(200);
    expect(view.actualMinor).toBe(120);
  });

  it("keeps late actuals isolated by operation attempt", () => {
    const view = applyBudgetEvents([
      budgetEvent({
        eventKey: "a1",
        type: "reservation",
        amount: 100,
        operationKey: "op",
        attempt: 1,
      }),
      budgetEvent({ eventKey: "a2", type: "release", amount: 100, operationKey: "op", attempt: 1 }),
      budgetEvent({
        eventKey: "b1",
        type: "reservation",
        amount: 100,
        operationKey: "op",
        attempt: 2,
      }),
      // A late callback for attempt 1 must not consume attempt 2's reservation.
      budgetEvent({ eventKey: "a3", type: "actual", amount: 100, operationKey: "op", attempt: 1 }),
    ]);
    expect(view.reservedMinor).toBe(100);
    expect(view.actualMinor).toBe(100);
  });

  it("does not let one attempt's actual consume another attempt's reservation", () => {
    const view = applyBudgetEvents([
      budgetEvent({
        eventKey: "r1",
        type: "reservation",
        amount: 100,
        operationKey: "op",
        attempt: 1,
      }),
      budgetEvent({
        eventKey: "r2",
        type: "reservation",
        amount: 50,
        operationKey: "op",
        attempt: 2,
      }),
      budgetEvent({ eventKey: "s1", type: "actual", amount: 100, operationKey: "op", attempt: 1 }),
    ]);
    expect(view.reservedMinor).toBe(50);
    expect(view.actualMinor).toBe(100);
  });

  it("applies corrections by referencing the original voucher, never by editing it", () => {
    const view = applyBudgetEvents([
      budgetEvent({ eventKey: "b1", type: "actual", amount: 300 }),
      budgetEvent({ eventKey: "b1-fix", type: "correction", amount: 100, reversalOf: "b1" }),
    ]);
    expect(view.actualMinor).toBe(200);
    // the original event remains in the ledger
    expect(view.hasUnknownAmount).toBe(false);
  });

  it("folds a correction after its original even when storage returns it first", () => {
    const view = applyBudgetEvents([
      budgetEvent({ eventKey: "b1-fix", type: "correction", amount: 100, reversalOf: "b1" }),
      budgetEvent({ eventKey: "b1", type: "actual", amount: 300 }),
    ]);
    expect(view.actualMinor).toBe(200);
  });

  it("reverses actual consumption back to the same reservation and folds duplicate vouchers once", () => {
    const view = applyBudgetEvents([
      budgetEvent({
        eventKey: "r1",
        type: "reservation",
        amount: 100,
        operationKey: "op",
        attempt: 1,
      }),
      budgetEvent({ eventKey: "a1", type: "actual", amount: 100, operationKey: "op", attempt: 1 }),
      budgetEvent({
        eventKey: "a1-fix",
        type: "correction",
        amount: 100,
        operationKey: "op",
        attempt: 1,
        reversalOf: "a1",
      }),
      budgetEvent({
        eventKey: "r1",
        type: "reservation",
        amount: 100,
        operationKey: "op",
        attempt: 1,
      }),
    ]);
    expect(view.reservedMinor).toBe(100);
    expect(view.actualMinor).toBe(0);
  });

  it("never treats unknown amounts as zero and refuses hard caps alongside them", () => {
    const unknownView = applyBudgetEvents([
      budgetEvent({ eventKey: "u1", type: "reservation", amount: "unknown" }),
    ]);
    expect(unknownView.hasUnknownAmount).toBe(true);
    expect(unknownView.reservedMinor).toBe(0);

    expect(checkBudgetHardCap({ view: unknownView, hardCapMinor: 1000 })).toMatchObject({
      ok: false,
      code: "out_of_range",
    });
    // without a hard cap, unknown amounts may proceed with explicit consent
    expect(checkBudgetHardCap({ view: unknownView, hardCapMinor: null })).toMatchObject({
      ok: true,
    });
  });

  it("removes an unknown reservation only through its matching release or reversal", () => {
    const reservation = budgetEvent({
      eventKey: "u1",
      type: "reservation",
      amount: "unknown",
      operationKey: "op",
      attempt: 1,
    });
    const released = applyBudgetEvents([
      reservation,
      budgetEvent({
        eventKey: "u2",
        type: "release",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
      }),
    ]);
    expect(released.hasUnknownAmount).toBe(false);

    const reversed = applyBudgetEvents([
      reservation,
      budgetEvent({
        eventKey: "u3",
        type: "correction",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
        reversalOf: "u1",
      }),
    ]);
    expect(reversed.hasUnknownAmount).toBe(false);
  });

  it("keeps multiple unknown reservations isolated by voucher and attempt", () => {
    const first = budgetEvent({
      eventKey: "u1",
      type: "reservation",
      amount: "unknown",
      operationKey: "op",
      attempt: 1,
    });
    const second = budgetEvent({
      eventKey: "u2",
      type: "reservation",
      amount: "unknown",
      operationKey: "op",
      attempt: 2,
    });
    const released = applyBudgetEvents([
      first,
      second,
      budgetEvent({
        eventKey: "u3",
        type: "release",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
      }),
    ]);
    expect(released.hasUnknownAmount).toBe(true);
    const restored = applyBudgetEvents([
      first,
      second,
      budgetEvent({
        eventKey: "u3",
        type: "release",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
      }),
      budgetEvent({
        eventKey: "u3-fix",
        type: "correction",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
        reversalOf: "u3",
      }),
    ]);
    expect(restored.hasUnknownAmount).toBe(true);
    const cleared = applyBudgetEvents([
      first,
      second,
      budgetEvent({
        eventKey: "u4",
        type: "correction",
        amount: "unknown",
        operationKey: "op",
        attempt: 1,
        reversalOf: "u1",
      }),
      budgetEvent({
        eventKey: "u5",
        type: "correction",
        amount: "unknown",
        operationKey: "op",
        attempt: 2,
        reversalOf: "u2",
      }),
    ]);
    expect(cleared.hasUnknownAmount).toBe(false);
  });

  it("enforces the hard cap on committed amounts when everything is known", () => {
    const view = applyBudgetEvents([
      budgetEvent({ eventKey: "k1", type: "reservation", amount: 400, operationKey: "op::1" }),
      budgetEvent({ eventKey: "k2", type: "actual", amount: 700, operationKey: "op::2" }),
    ]);
    expect(checkBudgetHardCap({ view, hardCapMinor: 1000 })).toMatchObject({
      ok: false,
      code: "out_of_range",
    });
    expect(checkBudgetHardCap({ view, hardCapMinor: 1100 })).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Run commands and events
// ---------------------------------------------------------------------------

describe("run commands", () => {
  it("requires requestId, deliverables and actor to start a run", () => {
    const ok = validateRunCommand("start", {
      projectId: "proj_1",
      planRef: { planId: "plan_1", revision: 2 },
      deliverableIds: ["dlv_1"],
      executionMode: "auto",
      requestId: "req_1",
      actor: "user_7",
    });
    expect(ok.ok).toBe(true);

    const noRequest = validateRunCommand("start", {
      projectId: "proj_1",
      planRef: { planId: "plan_1", revision: 2 },
      deliverableIds: ["dlv_1"],
      executionMode: "auto",
      actor: "user_7",
    });
    expect(noRequest).toMatchObject({ ok: false, code: "invalid_input" });

    const noDeliverables = validateRunCommand("start", {
      projectId: "proj_1",
      planRef: { planId: "plan_1", revision: 2 },
      deliverableIds: [],
      executionMode: "auto",
      requestId: "req_1",
      actor: "user_7",
    });
    expect(noDeliverables.ok).toBe(false);
  });

  it("validates decision/control/revision/read commands", () => {
    expect(
      validateRunCommand("control", { runId: "run_1", action: "pause", actor: "user_7" }).ok,
    ).toBe(true);
    expect(
      validateRunCommand("control", { runId: "run_1", action: "rewind", actor: "user_7" }).ok,
    ).toBe(false);
    expect(validateRunCommand("read", { runId: "run_1" }).ok).toBe(true);
    expect(
      validateRunCommand("decision", {
        runId: "run_1",
        decisionId: "dec_1",
        displayedSnapshotHash: "h",
        answer: { resolution: "approved", answeredBy: "user_7", answeredAtMs: 1 },
      }).ok,
    ).toBe(true);
    expect(
      validateRunCommand("revision", {
        runId: "run_1",
        patch: { patchId: "p1", planId: "plan_1", baseRevision: 1, summary: "s", ops: [] },
        actor: "user_7",
      }).ok,
    ).toBe(false); // ops min 1
  });

  it("keeps run events versioned and sequenced", () => {
    const event = RunEventSchema.parse({
      runId: "run_1",
      seq: 1,
      type: "run_started",
      actor: "user_7",
      createdAtMs: 1757100000000,
    });
    expect(event.payloadSchemaVersion).toBe(1);
    expect(event.payload).toEqual({});
    expect(RunStatusSchema.options).toContain("blocked");
  });
});

// ---------------------------------------------------------------------------
// PORTS — closed service set, no always-succeed defaults
// ---------------------------------------------------------------------------

describe("production services", () => {
  it("exposes exactly the closed port set from contracts.md", () => {
    expect([...PRODUCTION_SERVICE_KEYS].sort()).toEqual(
      [
        "planSkillRunner",
        "commitPlan",
        "prepareMaterials",
        "compileRequest",
        "submitGeneration",
        "assessQuality",
        "planRepair",
        "renderTimeline",
      ].sort(),
    );
    expect(OperationTypeSchema.options.length).toBeGreaterThan(0);
  });

  it("fails loudly for unwired ports instead of pretending success", async () => {
    const services = createProductionServices();
    expect(isServiceWired(services, "compileRequest")).toBe(false);
    await expect(services.compileRequest({} as never)).rejects.toThrow(
      'production service "compileRequest" is not wired',
    );
    await expect(services.assessQuality({} as never)).rejects.toThrow(/not wired/);
  });

  it("accepts per-port test injections", async () => {
    const services = createProductionServices({
      renderTimeline: async () => ({
        ok: true,
        value: {
          artifact: {
            artifactId: "art_1",
            kind: "main",
            candidateId: null,
            timelineId: "tl_1",
            planRevision: 1,
            contentHash: "sha256_out",
            location: { kind: "local_path", value: "/tmp/out.mp4" },
            durationMs: 8000,
            widthPx: 1920,
            heightPx: 1080,
            fps: null,
            tracks: ["video", "audio"],
            gateRef: "gate_1",
            derivedFrom: null,
          },
        },
      }),
    });
    expect(isServiceWired(services, "renderTimeline")).toBe(true);
    const rendered = await services.renderTimeline({
      planRef: { planId: "plan_1", revision: 1 },
      timeline: { timelineId: "tl_1", revision: 1, fps: { num: 24, den: 1 }, durationMs: 8000 },
    });
    expect(rendered.ok).toBe(true);
    expect(isServiceWired(services, "compileRequest")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Capability wiring — production_operation stays closed until E-06
// ---------------------------------------------------------------------------

describe("production_operation capability", () => {
  it("exists with worker_internal reserved but fully closed in this build", () => {
    const capability = taskCapability("production_operation");
    expect(capability.availability).toBe("disabled");
    expect(capability.creatableEntrypoints).toEqual([]);
    expect(capability.agentCreatable).toBe(false);
    expect(capability.noWorker).toBe(true);
    for (const entrypoint of ["page_route", "agent_tool", "worker_internal"] as const) {
      expect(assertTaskCreatable({ type: "production_operation", entrypoint })).toMatchObject({
        ok: false,
        error: { code: "disabled_task_type" },
      });
    }
  });
});
