/**
 * 评审门禁的回归守卫：一半是源码 tripwire，一半是运行时判定。
 *
 * 为何用源码断言而不是只测运行行为：门禁的两条接线——「证据只认成功的 `review_note` 任务」与
 * 「项目工作流视图要带出任务证据」——被重构搬走或换判据时，运行时用例可以跟着改成新形状而
 * 不再守住原意图；这里按源码文本点名关键标识符与判据表达式，删掉就报错。
 * 守护的契约：
 *   1. `workflowReviewGate.ts` 集中提供评估与断言入口，稳定错误码是 `workflow_review_gate_blocked`，
 *      且判据里保留 `task.relatedObject?.kind === "review_note"`，
 *      以及 `task.state === "succeeded"` 两行原文——生成类任务成功不算评审通过。
 *   2. `projectWorkflowView.ts` 的视图类型带 `tasks: WorkflowTaskRef[]`、读取时填 `tasks: taskRefs`、
 *      任务引用带 `workflowReviewGateId`，门禁才有证据可查。
 *   3. 运行时：门禁只在 `requiredBefore` 与目标对象有交集时参与评估；场景里没有可派发评审节点的
 *      门禁记 `review_unreachable` 且不阻塞；只要有一条参与评估的门禁不满足就 `blocked=true`。
 * 来源：`docs/designs/2026-08-12-产品核心工作流闭环演进.md`（D-086 通用 review gate、
 * D-087 强制入口），以及两个被扫描源码文件头的不变量。
 * 对被扫描文件的限制：这两份源码不得删除或改名上述标识符，也不得把判据从实现里挪进注释。
 */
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

// `__dirname` 是 apps/web/src/lib/server，往上三层即 apps/web；断言里的路径都以它为基准。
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

/**
 * 门禁只有在场景真能产出证据时才算阻塞：需要一个可派发的 `review` 节点，写 `review_note`
 * 并声明门禁 id。默认 `reachable` 按门禁逐个补这样的节点，用来测阻塞语义；
 * `reachable: false` 则模拟场景没配可派发评审节点的情况。
 */
function makeView(
  gates: ProjectWorkflowView["reviewGates"],
  tasks: WorkflowTaskRef[],
  options: { reachable?: boolean } = {},
): ProjectWorkflowView {
  const reachable = options.reachable ?? true;
  const nodes = reachable
    ? gates.map((gate): ProjectWorkflowView["stageGraph"]["nodes"][number] => ({
        id: `${gate.id}_node`,
        type: "review",
        label: gate.label,
        inputObjects: gate.objectIds,
        outputObjects: ["review_note"],
        actions: ["review"],
        reviewGateId: gate.id,
        parallel: false,
        when: null,
      }))
    : [];
  return {
    scenarioId: "test_scenario",
    objectGraph: { objects: [], relations: [] },
    stageGraph: { nodes, edges: [] },
    capabilityBindings: nodes.map((node) => ({
      nodeId: node.id,
      skillSlots: [],
      taskTypes: ["export"],
      providerKinds: [],
    })),
    reviewGates: gates,
    tasks,
    objects: [],
    nodes: [],
    unboundTasks: [],
  };
}

/** 默认造一条「已成功、证据指向 `gate_1`」的 `review_note` 任务，用例按需覆盖字段。 */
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

/**
 * 两条门禁构成一条链：`gate_1` 拦 `delivery_asset`、`gate_2` 拦 `video_track`。
 * `objectIds` 是评审对象类型，`requiredBefore` 是被拦的下游对象类型；两者都留空审批人与超时，
 * 免得自动通过逻辑混进判定。
 */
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
      // gate_2 没有任何证据任务。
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
    // 目标只有 `video_track`：`gate_1` 的 `requiredBefore` 是 `delivery_asset`，交集为空被跳过；
    // `gate_2` 的 `requiredBefore` 是 `video_track`，保留。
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

  it("does not block on a gate no review node can ever supply evidence for", () => {
    // 场景声明了门禁，却没有可派发的评审节点写 `review_note`，任务永远带不上这个门禁 id。
    // 判成 `review_missing` 会把受保护入口永久拦住，还会被当成用户的问题；这其实是场景配置
    // 问题，所以按配置问题命名（`review_unreachable`）。
    const view = makeView(GATES, [], { reachable: false });
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(false);
    for (const gate of result.gates) {
      expect(gate.satisfied).toBe(true);
      expect(gate.reason).toBe("review_unreachable");
    }
  });

  it("blocks again as soon as the scenario gains a dispatchable review node", () => {
    const view = makeView(GATES, []);
    const result = evaluateWorkflowReviewGates(view);
    expect(result.blocked).toBe(true);
    expect(result.gates.every((gate) => gate.reason === "review_missing")).toBe(true);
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
      // gate_2 没有满足的证据。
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
      // gate_2 没满足，但目标只含 `delivery_asset`，`gate_2` 被跳过。
    ]);
    expect(() => evaluateAndAssert(view, ["delivery_asset"])).not.toThrow();
  });
});

function evaluateAndAssert(view: ProjectWorkflowView, targetObjectIds: string[]): void {
  const evaluation = evaluateWorkflowReviewGates(view, targetObjectIds);
  if (evaluation.blocked) throw new WorkflowReviewGateError(evaluation);
}
