import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectWorkflowView, WorkflowTaskRef } from "./projectWorkflowView";
import {
  WorkflowReviewGateError,
  type WorkflowReviewGateStatus,
  evaluateProjectWorkflowReviewGates,
  evaluateWorkflowReviewGates,
} from "./workflowReviewGate";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("workflow review gate contract", () => {
  it("centralizes review gate evaluation without treating generation tasks as approval", () => {
    const source = read("src/lib/server/workflowReviewGate.ts");
    expect(source).toContain("evaluateProjectWorkflowReviewGates");
    expect(source).toContain("assertProjectWorkflowReviewGates");
    expect(source).toContain("WorkflowReviewGateError");
    expect(source).toContain("workflow_review_gate_blocked");
    expect(source).toContain('task.relatedObject?.kind === "review_note"');
    expect(source).toContain('task.state === "succeeded"');
  });

  it("keeps the project workflow view carrying task evidence for review gates", () => {
    const source = read("src/lib/server/projectWorkflowView.ts");
    expect(source).toContain("tasks: WorkflowTaskRef[]");
    expect(source).toContain("tasks: taskRefs");
    expect(source).toContain("workflowReviewGateId");
  });
});

function makeView(
  gates: ProjectWorkflowView["reviewGates"],
  tasks: WorkflowTaskRef[],
): ProjectWorkflowView {
  return {
    scenarioId: "test_scenario",
    objectGraph: { objects: [], relations: [] },
    stageGraph: { nodes: [], edges: [] },
    capabilityBindings: [],
    reviewGates: gates,
    tasks,
    objects: [],
    nodes: [],
    unboundTasks: [],
  };
}

function makeTask(override: Partial<WorkflowTaskRef>): WorkflowTaskRef {
  return {
    id: "tsk_x",
    type: "review_note",
    state: "succeeded",
    relatedObject: { kind: "review_note", id: "rn_1" },
    workflowNodeId: null,
    workflowReviewGateId: "gate_1",
    createdAt: 1,
    ...override,
  };
}

const GATES = [
  {
    id: "gate_1",
    label: "Gate 1",
    objectIds: ["video_track"],
    requiredBefore: ["delivery_asset"],
    approvers: [],
    timeoutHours: null,
    autoApproveOnTimeout: false,
    conditions: [],
  },
  {
    id: "gate_2",
    label: "Gate 2",
    objectIds: ["audio_binding"],
    requiredBefore: ["video_track"],
    approvers: [],
    timeoutHours: null,
    autoApproveOnTimeout: false,
    conditions: [],
  },
];

describe("evaluateWorkflowReviewGates runtime", () => {
  it("satisfies a gate when a succeeded review_note task references it", () => {
    const singleGate = [
      {
        id: "gate_1",
        label: "Gate 1",
        objectIds: ["video_track"],
        requiredBefore: ["delivery_asset"],
        approvers: [],
        timeoutHours: null,
        autoApproveOnTimeout: false,
        conditions: [],
      },
    ];
    const view = makeView(singleGate, [
      makeTask({ id: "tsk_ok", state: "succeeded", workflowReviewGateId: "gate_1" }),
    ]);
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(false);
    const gate1 = result.gates.find((g) => g.id === "gate_1");
    expect(gate1?.satisfied).toBe(true);
    expect(gate1?.reason).toBe("review_note_succeeded");
    expect(gate1?.evidenceTaskIds).toEqual(["tsk_ok"]);
  });

  it("does not satisfy a gate when evidence is a non-review_note task even if succeeded", () => {
    const view = makeView(GATES, [
      makeTask({
        id: "tsk_gen",
        type: "video_generation",
        state: "succeeded",
        relatedObject: { kind: "video_track", id: "trk_1" },
        workflowReviewGateId: "gate_1",
      }),
    ]);
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(true);
    const gate1 = result.gates.find((g) => g.id === "gate_1");
    expect(gate1?.satisfied).toBe(false);
    expect(gate1?.reason).toBe("review_missing");
    expect(gate1?.evidenceTaskIds).toEqual(["tsk_gen"]);
  });

  it("does not satisfy a gate when review_note task is pending or failed", () => {
    const view = makeView(GATES, [
      makeTask({ id: "tsk_pending", state: "pending", workflowReviewGateId: "gate_1" }),
      makeTask({ id: "tsk_failed", state: "failed", workflowReviewGateId: "gate_2" }),
    ]);
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(true);
    expect(result.gates.find((g) => g.id === "gate_1")?.satisfied).toBe(false);
    expect(result.gates.find((g) => g.id === "gate_2")?.satisfied).toBe(false);
  });

  it("reports blocked=true when at least one gate is unsatisfied (mixed state)", () => {
    const view = makeView(GATES, [
      makeTask({ id: "tsk_ok", state: "succeeded", workflowReviewGateId: "gate_1" }),
      // gate_2 has no evidence
    ]);
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(true);
    expect(result.gates.find((g) => g.id === "gate_1")?.satisfied).toBe(true);
    expect(result.gates.find((g) => g.id === "gate_2")?.satisfied).toBe(false);
  });

  it("evaluates all gates when targetObjectIds is empty (appliesToTargets = requiredBefore)", () => {
    const view = makeView(GATES, []);
    const result = evaluateWorkflowReviewGates(view, []);
    expect(result.targetObjectIds).toEqual([]);
    expect(result.gates).toHaveLength(2);
    const gate1 = result.gates.find((g) => g.id === "gate_1");
    expect(gate1?.appliesToTargets).toEqual(["delivery_asset"]);
  });

  it("skips gates whose requiredBefore does not intersect targetObjectIds", () => {
    const view = makeView(GATES, []);
    // target only video_track → gate_1 (requiredBefore=delivery_asset) skipped,
    // gate_2 (requiredBefore=video_track) kept
    const result = evaluateWorkflowReviewGates(view, ["video_track"]);
    expect(result.gates.map((g) => g.id)).toEqual(["gate_2"]);
    const gate2 = result.gates.find((g) => g.id === "gate_2");
    expect(gate2?.appliesToTargets).toEqual(["video_track"]);
  });

  it("returns empty gates when no gate intersects targetObjectIds", () => {
    const view = makeView(GATES, []);
    const result = evaluateWorkflowReviewGates(view, ["nonexistent_object"]);
    expect(result.gates).toEqual([]);
    expect(result.blocked).toBe(false);
  });

  it("blocked=false only when every evaluated gate is satisfied", () => {
    const singleGate = [
      {
        id: "gate_1",
        label: "Gate 1",
        objectIds: ["video_track"],
        requiredBefore: ["delivery_asset"],
        approvers: [],
        timeoutHours: null,
        autoApproveOnTimeout: false,
        conditions: [],
      },
    ];
    const viewOk = makeView(singleGate, [
      makeTask({ id: "tsk_ok", state: "succeeded", workflowReviewGateId: "gate_1" }),
    ]);
    expect(evaluateWorkflowReviewGates(viewOk).blocked).toBe(false);

    const viewFail = makeView(singleGate, []);
    expect(evaluateWorkflowReviewGates(viewFail).blocked).toBe(true);
  });
});

describe("assertProjectWorkflowReviewGates", () => {
  it("does not throw when gates are satisfied", () => {
    const view = makeView(GATES, [
      makeTask({ id: "tsk_ok1", state: "succeeded", workflowReviewGateId: "gate_1" }),
      makeTask({ id: "tsk_ok2", state: "succeeded", workflowReviewGateId: "gate_2" }),
    ]);
    expect(() => evaluateAndAssert(view, [])).not.toThrow();
  });

  it("throws WorkflowReviewGateError when any gate is unsatisfied", () => {
    const view = makeView(GATES, [
      makeTask({ id: "tsk_ok1", state: "succeeded", workflowReviewGateId: "gate_1" }),
      // gate_2 unsatisfied
    ]);
    expect(() => evaluateAndAssert(view, [])).toThrow(WorkflowReviewGateError);
    try {
      evaluateAndAssert(view, []);
      throw new Error("should have thrown");
    } catch (err) {
      const eval_ = (err as WorkflowReviewGateError).evaluation;
      expect(eval_.blocked).toBe(true);
      expect(eval_.gates.find((g) => g.id === "gate_2")?.satisfied).toBe(false);
    }
  });

  it("does not throw when targetObjectIds filters out all unsatisfied gates", () => {
    const view = makeView(GATES, [
      makeTask({ id: "tsk_ok1", state: "succeeded", workflowReviewGateId: "gate_1" }),
      // gate_2 unsatisfied, but target only includes delivery_asset → gate_2 skipped
    ]);
    expect(() => evaluateAndAssert(view, ["delivery_asset"])).not.toThrow();
  });
});

function evaluateAndAssert(view: ProjectWorkflowView, targetObjectIds: string[]): void {
  const evaluation = evaluateWorkflowReviewGates(view, targetObjectIds);
  if (evaluation.blocked) throw new WorkflowReviewGateError(evaluation);
}
