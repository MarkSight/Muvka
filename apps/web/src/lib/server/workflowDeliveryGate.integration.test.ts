import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  type DeliveryGateResolution,
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  recordManualDeliveryGateDecision,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import {
  DELIVERY_GATE_ASSERTION_TARGETS,
  evaluateDeliveryGateAssertion,
  evaluateProjectDeliveryGateAssertion,
} from "./deliveryGateAssertion";
import type { ProjectWorkflowView, WorkflowTaskRef } from "./projectWorkflowView";
import { evaluateWorkflowReviewGates } from "./workflowReviewGate";

const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_delivery",
  actor: "system" as const,
  source: "task" as const,
  operationId: "workflow-delivery-gate-test",
};
const gateIdentity = {
  candidateKind: "media_candidate",
  candidateId: "candidate_delivery",
  policyVersion: "delivery-v1",
  sourceFingerprint: "source-v1",
};

function dbFixture(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({
      id: "usr_delivery",
      name: "Delivery user",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: context.projectId,
      userId: "usr_delivery",
      name: "Delivery project",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function currentResolution(
  db: MarkArtLandDb,
  status: "pass" | "pending" | "fail" | "manual" = "pass",
): DeliveryGateResolution {
  const created = createOrReuseDeliveryGateRun(db, context, gateIdentity);
  if (!created.ok) throw new Error(created.message);
  if (status === "pass" || status === "fail") {
    const check = recordDeliveryGateResult(db, context, created.value.id, {
      checkSource: "spec",
      checkId: `spec-${status}`,
      status,
      ruleSource: "integration",
    });
    if (!check.ok) throw new Error(check.message);
    const completed = setDeliveryGateRunStatus(db, context, created.value.id, status);
    if (!completed.ok) throw new Error(completed.message);
  }
  if (status === "manual") {
    const decision = recordManualDeliveryGateDecision(
      db,
      { ...context, actor: "user" },
      created.value.id,
      { decision: "approve", reviewerId: "usr_delivery", reason: "人工确认" },
    );
    if (!decision.ok) throw new Error(decision.message);
  }
  const resolved = resolveDeliveryGate(db, context, gateIdentity);
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved.value;
}

function task(override: Partial<WorkflowTaskRef>): WorkflowTaskRef {
  return {
    id: "task_1",
    type: "export",
    state: "succeeded",
    relatedObject: { kind: "review_note", id: "review_1" },
    workflowNodeId: "delivery_review",
    workflowReviewGateId: "delivery_review",
    createdAt: 1,
    ...override,
  };
}

function workflowView(
  reachable: boolean,
  taskEvidence: WorkflowTaskRef[] = [],
): ProjectWorkflowView {
  const reviewGate = {
    id: "delivery_review",
    label: "Delivery review",
    objectIds: ["video_track"],
    requiredBefore: ["delivery_asset"],
    approvers: [],
    timeoutHours: null,
    autoApproveOnTimeout: false,
    conditions: [],
  };
  return {
    scenarioId: "delivery-test",
    objectGraph: { objects: [], relations: [] },
    stageGraph: {
      nodes: reachable
        ? [
            {
              id: "delivery_review",
              type: "review",
              label: "Delivery review",
              inputObjects: ["video_track"],
              outputObjects: ["review_note"],
              actions: ["review"],
              reviewGateId: "delivery_review",
              parallel: false,
              when: null,
            },
          ]
        : [],
      edges: [],
    },
    capabilityBindings: reachable
      ? [{ nodeId: "delivery_review", skillSlots: [], taskTypes: ["export"], providerKinds: [] }]
      : [],
    reviewGates: [reviewGate],
    tasks: taskEvidence,
    objects: [],
    nodes: [],
    unboundTasks: [],
  };
}

describe("工作流交付 gate 集成：D-086、D-087、D-098、D-099", () => {
  it("只接受可达 review node 的成功 review_note；普通生成不会自动批准，不可达配置不阻断工作流但阻断交付", () => {
    const generatedOnly = evaluateWorkflowReviewGates(
      workflowView(true, [
        task({ type: "video_generation", relatedObject: { kind: "video_track", id: "track_1" } }),
      ]),
      ["delivery_asset"],
    );
    expect(generatedOnly).toMatchObject({
      blocked: true,
      gates: [{ satisfied: false, reason: "review_missing" }],
    });

    const reviewed = evaluateWorkflowReviewGates(workflowView(true, [task({ id: "review_ok" })]), [
      "delivery_asset",
    ]);
    expect(reviewed).toMatchObject({
      blocked: false,
      gates: [{ satisfied: true, reason: "review_note_succeeded" }],
    });

    // 不可达 gate 是场景配置问题，不是用户问题：工作流入口保持不阻断（main 既有决策），
    // 但 reason 仍具名为 review_unreachable，交付断言据此拒绝——两个特性在此并存。
    const unreachable = evaluateWorkflowReviewGates(workflowView(false), ["delivery_asset"]);
    expect(unreachable).toMatchObject({
      blocked: false,
      gates: [{ satisfied: true, reason: "review_unreachable" }],
    });
    const rejected = evaluateDeliveryGateAssertion(
      { target: "delivery_asset" },
      { applicability: "unchecked", status: "unchecked" },
      unreachable,
    );
    expect(rejected.reasons).toEqual(["delivery_gate_unchecked", "workflow_review_unreachable"]);
    expect(rejected.allowed).toBe(false);
  });

  it("仅 current pass 可为三个交付目标放行，并将每种旧或失败状态映射为具名原因", () => {
    const db = dbFixture();
    const passing = currentResolution(db, "pass");
    const noReviewGates = { blocked: false, targetObjectIds: [], gates: [] };
    for (const target of DELIVERY_GATE_ASSERTION_TARGETS) {
      expect(evaluateDeliveryGateAssertion({ target }, passing, noReviewGates)).toMatchObject({
        target,
        allowed: true,
        reasons: ["delivery_gate_passed", "workflow_review_gates_absent"],
      });
    }

    const stale = resolveDeliveryGate(db, context, {
      ...gateIdentity,
      policyVersion: "delivery-v2",
    });
    const legacy = resolveDeliveryGate(db, context, {
      ...gateIdentity,
      candidateId: "legacy_candidate",
      legacyErrorReason: '{"gate":"pass"}',
    });
    if (!stale.ok || !legacy.ok) throw new Error("delivery gate resolution failed");
    const cases: Array<[DeliveryGateResolution, string]> = [
      [stale.value, "delivery_gate_stale"],
      [legacy.value, "delivery_gate_legacy_unchecked"],
      [{ applicability: "unchecked", status: "unchecked" }, "delivery_gate_unchecked"],
    ];
    for (const [gate, reason] of cases) {
      const evaluation = evaluateDeliveryGateAssertion({ target: "export" }, gate, noReviewGates);
      expect(evaluation).toMatchObject({
        allowed: false,
        reasons: [reason, "workflow_review_gates_absent"],
      });
    }
  });

  it("current pending、fail 与未获批准的 manual 都 fail closed；持久化 user approve 加显式调用许可才放行", () => {
    const noReviewGates = { blocked: false, targetObjectIds: [], gates: [] };
    for (const [status, reason] of [
      ["pending", "delivery_gate_pending"],
      ["fail", "delivery_gate_failed"],
    ] as const) {
      const evaluation = evaluateDeliveryGateAssertion(
        { target: "delivery_variant" },
        currentResolution(dbFixture(), status),
        noReviewGates,
      );
      expect(evaluation).toMatchObject({
        allowed: false,
        reasons: [reason, "workflow_review_gates_absent"],
      });
    }

    const manual = currentResolution(dbFixture(), "manual");
    expect(
      evaluateDeliveryGateAssertion({ target: "delivery_variant" }, manual, noReviewGates),
    ).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_manual_not_allowed", "workflow_review_gates_absent"],
    });
    expect(
      evaluateDeliveryGateAssertion(
        { target: "delivery_variant", allowManualApproval: true },
        manual,
        noReviewGates,
      ),
    ).toMatchObject({
      allowed: true,
      reasons: ["delivery_gate_manual_approved", "workflow_review_gates_absent"],
    });
    if (manual.applicability !== "current") throw new Error("expected current manual gate");
    const missingManualDecision = { ...manual, run: { ...manual.run, manualDecision: null } };
    expect(
      evaluateDeliveryGateAssertion(
        { target: "delivery_variant", allowManualApproval: true },
        missingManualDecision,
        noReviewGates,
      ),
    ).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_manual_not_approved", "workflow_review_gates_absent"],
    });
  });

  it("项目入口同时消费 current pass 与实际成功 review_note，且拒绝普通生成任务", () => {
    const db = dbFixture();
    currentResolution(db, "pass");
    db.insert(tasks)
      .values({
        id: "generated_task",
        projectId: context.projectId,
        type: "video_generation",
        state: "succeeded",
        relatedObject: { kind: "video_track", id: "track_1" },
        payload: {
          workflowNodeId: "clip_video",
          workflowReviewGateId: "game_promo_delivery_review",
        },
        createdAt: 1,
      })
      .run();
    const blocked = evaluateProjectDeliveryGateAssertion(db, context, {
      ...gateIdentity,
      target: "delivery_asset",
      workflowTargetObjectIds: ["delivery_asset"],
    });
    expect(blocked).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_passed", "workflow_review_missing"],
    });

    db.insert(tasks)
      .values({
        id: "review_task",
        projectId: context.projectId,
        type: "export",
        state: "succeeded",
        relatedObject: { kind: "review_note", id: "review_1" },
        payload: {
          workflowNodeId: "delivery_review",
          workflowReviewGateId: "game_promo_delivery_review",
        },
        createdAt: 2,
      })
      .run();
    expect(
      evaluateProjectDeliveryGateAssertion(db, context, {
        ...gateIdentity,
        target: "delivery_asset",
        workflowTargetObjectIds: ["delivery_asset"],
      }),
    ).toMatchObject({ allowed: true, reasons: ["delivery_gate_passed"] });
  });
});
