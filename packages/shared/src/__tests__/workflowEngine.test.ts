/**
 * 场景阶段图的求值引擎守护（`workflowEngine.ts`）：条件求值、活跃节点、拓扑序。
 *
 * 守护的契约：条件按 field/operator/value 求值；`resolveActiveNodes` 只让「所有入边都活跃」
 * 的 join 节点激活，前驱不活跃的节点跟着不活跃；条件为 false 的边直接忽略（两端都可能成为
 * 根）；拓扑序对环必须报错而不是给出一个看似成功的顺序。
 * fixture 的节点 id（`start`/`middle`/`join`）与 label 都是固定值。
 */
import { describe, expect, it } from "vitest";
import {
  evaluateCondition,
  findLeafNodes,
  findRootNodes,
  getPredecessors,
  getSuccessors,
  isEdgeActive,
  isNodeConditionSatisfied,
  resolveActiveNodes,
  topologicalOrder,
} from "../workflowEngine.js";
import type { ScenarioStageGraph } from "../workflowObject.js";

describe("evaluateCondition", () => {
  it("evaluates eq operator", () => {
    expect(
      evaluateCondition({ field: "status", operator: "eq", value: "active" }, { status: "active" }),
    ).toBe(true);
    expect(
      evaluateCondition(
        { field: "status", operator: "eq", value: "active" },
        { status: "inactive" },
      ),
    ).toBe(false);
  });

  it("evaluates neq operator", () => {
    expect(
      evaluateCondition(
        { field: "status", operator: "neq", value: "active" },
        { status: "inactive" },
      ),
    ).toBe(true);
    expect(
      evaluateCondition(
        { field: "status", operator: "neq", value: "active" },
        { status: "active" },
      ),
    ).toBe(false);
  });

  it("evaluates gt operator", () => {
    expect(
      evaluateCondition({ field: "budget", operator: "gt", value: 100 }, { budget: 150 }),
    ).toBe(true);
    expect(evaluateCondition({ field: "budget", operator: "gt", value: 100 }, { budget: 50 })).toBe(
      false,
    );
    expect(
      evaluateCondition({ field: "budget", operator: "gt", value: 100 }, { budget: 100 }),
    ).toBe(false);
  });

  it("evaluates gte operator", () => {
    expect(
      evaluateCondition({ field: "budget", operator: "gte", value: 100 }, { budget: 100 }),
    ).toBe(true);
    expect(
      evaluateCondition({ field: "budget", operator: "gte", value: 100 }, { budget: 99 }),
    ).toBe(false);
  });

  it("evaluates lt operator", () => {
    expect(evaluateCondition({ field: "budget", operator: "lt", value: 100 }, { budget: 50 })).toBe(
      true,
    );
    expect(
      evaluateCondition({ field: "budget", operator: "lt", value: 100 }, { budget: 150 }),
    ).toBe(false);
  });

  it("evaluates lte operator", () => {
    expect(
      evaluateCondition({ field: "budget", operator: "lte", value: 100 }, { budget: 100 }),
    ).toBe(true);
    expect(
      evaluateCondition({ field: "budget", operator: "lte", value: 100 }, { budget: 101 }),
    ).toBe(false);
  });

  it("evaluates in operator", () => {
    expect(
      evaluateCondition(
        { field: "tier", operator: "in", value: ["gold", "platinum"] },
        { tier: "gold" },
      ),
    ).toBe(true);
    expect(
      evaluateCondition(
        { field: "tier", operator: "in", value: ["gold", "platinum"] },
        { tier: "silver" },
      ),
    ).toBe(false);
  });

  it("evaluates exists operator", () => {
    expect(evaluateCondition({ field: "name", operator: "exists" }, { name: "test" })).toBe(true);
    expect(evaluateCondition({ field: "name", operator: "exists" }, {})).toBe(false);
    expect(evaluateCondition({ field: "name", operator: "exists" }, { name: null })).toBe(false);
  });

  it("returns false for non-numeric comparisons with gt/lt", () => {
    expect(evaluateCondition({ field: "name", operator: "gt", value: 100 }, { name: "test" })).toBe(
      false,
    );
  });
});

describe("isEdgeActive", () => {
  it("returns true for unconditional edges", () => {
    expect(isEdgeActive({ from: "a", to: "b", condition: null }, {})).toBe(true);
  });

  it("evaluates conditional edges", () => {
    const edge = {
      from: "a",
      to: "b",
      condition: { field: "budget_tier", operator: "gt" as const, value: 1 },
    };
    expect(isEdgeActive(edge, { budget_tier: 2 })).toBe(true);
    expect(isEdgeActive(edge, { budget_tier: 1 })).toBe(false);
  });
});

describe("resolveActiveNodes", () => {
  const simpleGraph: ScenarioStageGraph = {
    nodes: [
      {
        id: "start",
        type: "input",
        label: "Start",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "middle",
        type: "generate",
        label: "Middle",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "end",
        type: "export",
        label: "End",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [
      { from: "start", to: "middle", condition: null },
      { from: "middle", to: "end", condition: null },
    ],
  };

  it("activates all nodes for unconditional graph", () => {
    const active = resolveActiveNodes(simpleGraph, {});
    expect(active).toEqual(new Set(["start", "middle", "end"]));
  });

  it("deactivates nodes behind failed conditions", () => {
    const conditionalGraph: ScenarioStageGraph = {
      nodes: simpleGraph.nodes,
      edges: [
        {
          from: "start",
          to: "middle",
          condition: { field: "enabled", operator: "eq", value: true },
        },
        { from: "middle", to: "end", condition: null },
      ],
    };
    const active = resolveActiveNodes(conditionalGraph, { enabled: false });
    expect(active.has("start")).toBe(true);
    expect(active.has("middle")).toBe(false);
    // end 的前驱 middle 不活跃，所以 end 也不该活跃
    expect(active.has("end")).toBe(false);
  });

  it("handles parallel (join) nodes requiring all incoming edges", () => {
    const parallelGraph: ScenarioStageGraph = {
      nodes: [
        {
          id: "start",
          type: "input",
          label: "Start",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "branch_a",
          type: "generate",
          label: "A",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "branch_b",
          type: "generate",
          label: "B",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "join",
          type: "generate",
          label: "Join",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: true,
          when: null,
        },
      ],
      edges: [
        { from: "start", to: "branch_a", condition: null },
        {
          from: "start",
          to: "branch_b",
          condition: { field: "enable_b", operator: "eq", value: true },
        },
        { from: "branch_a", to: "join", condition: null },
        { from: "branch_b", to: "join", condition: null },
      ],
    };

    // enable_b 为 false 时 branch_b 那条边不活跃，join 不该激活
    const activeWithoutB = resolveActiveNodes(parallelGraph, { enable_b: false });
    expect(activeWithoutB.has("join")).toBe(false);

    // enable_b 为 true 时所有边都活跃，join 应当激活
    const activeWithB = resolveActiveNodes(parallelGraph, { enable_b: true });
    expect(activeWithB.has("join")).toBe(true);
  });
});

describe("topologicalOrder", () => {
  it("returns nodes in topological order", () => {
    const graph: ScenarioStageGraph = {
      nodes: [
        {
          id: "c",
          type: "generate",
          label: "C",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "a",
          type: "input",
          label: "A",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "b",
          type: "generate",
          label: "B",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
      ],
      edges: [
        { from: "a", to: "b", condition: null },
        { from: "b", to: "c", condition: null },
      ],
    };
    const order = topologicalOrder(graph);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
  });

  it("ignores inactive edges", () => {
    const graph: ScenarioStageGraph = {
      nodes: [
        {
          id: "a",
          type: "input",
          label: "A",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "b",
          type: "generate",
          label: "B",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
      ],
      edges: [{ from: "a", to: "b", condition: { field: "enabled", operator: "eq", value: true } }],
    };
    // 条件为 false 时这条边被忽略，两个节点都成了根
    const order = topologicalOrder(graph, { enabled: false });
    expect(order).toHaveLength(2);
  });

  it("throws on cycle detection", () => {
    const graph: ScenarioStageGraph = {
      nodes: [
        {
          id: "a",
          type: "input",
          label: "A",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
        {
          id: "b",
          type: "generate",
          label: "B",
          inputObjects: [],
          outputObjects: [],
          actions: [],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
      ],
      edges: [
        { from: "a", to: "b", condition: null },
        { from: "b", to: "a", condition: null },
      ],
    };
    expect(() => topologicalOrder(graph)).toThrow("cycle");
  });
});

describe("graph helpers", () => {
  const graph: ScenarioStageGraph = {
    nodes: [
      {
        id: "a",
        type: "input",
        label: "A",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "b",
        type: "generate",
        label: "B",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "c",
        type: "export",
        label: "C",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [
      { from: "a", to: "b", condition: null },
      { from: "b", to: "c", condition: null },
    ],
  };

  it("finds root nodes", () => {
    expect(findRootNodes(graph)).toEqual(["a"]);
  });

  it("finds leaf nodes", () => {
    expect(findLeafNodes(graph)).toEqual(["c"]);
  });

  it("gets predecessors", () => {
    expect(getPredecessors(graph, "b")).toEqual(["a"]);
    expect(getPredecessors(graph, "a")).toEqual([]);
  });

  it("gets successors", () => {
    expect(getSuccessors(graph, "b")).toEqual(["c"]);
    expect(getSuccessors(graph, "c")).toEqual([]);
  });
});

describe("isNodeConditionSatisfied", () => {
  it("returns true when when is null", () => {
    expect(isNodeConditionSatisfied(null, {})).toBe(true);
  });

  it("returns true when when is undefined", () => {
    expect(isNodeConditionSatisfied(undefined, {})).toBe(true);
  });

  it("returns true when all conditions match", () => {
    expect(
      isNodeConditionSatisfied(
        { mode: "advanced", tier: "gold" },
        { mode: "advanced", tier: "gold" },
      ),
    ).toBe(true);
  });

  it("returns false when any condition does not match", () => {
    expect(isNodeConditionSatisfied({ mode: "advanced" }, { mode: "basic" })).toBe(false);
  });

  it("returns false when context key is missing", () => {
    expect(isNodeConditionSatisfied({ mode: "advanced" }, {})).toBe(false);
  });
});

describe("resolveActiveNodes with when conditions", () => {
  const graphWithWhen: ScenarioStageGraph = {
    nodes: [
      {
        id: "root",
        type: "input",
        label: "Root",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "basic_path",
        type: "generate",
        label: "Basic",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: { mode: "basic" },
      },
      {
        id: "advanced_path",
        type: "generate",
        label: "Advanced",
        inputObjects: [],
        outputObjects: [],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: { mode: "advanced" },
      },
    ],
    edges: [
      { from: "root", to: "basic_path", condition: null },
      { from: "root", to: "advanced_path", condition: null },
    ],
  };

  it("activates only nodes whose when condition matches", () => {
    const active = resolveActiveNodes(graphWithWhen, { mode: "basic" });
    expect(active.has("root")).toBe(true);
    expect(active.has("basic_path")).toBe(true);
    expect(active.has("advanced_path")).toBe(false);
  });

  it("activates advanced path when mode is advanced", () => {
    const active = resolveActiveNodes(graphWithWhen, { mode: "advanced" });
    expect(active.has("root")).toBe(true);
    expect(active.has("basic_path")).toBe(false);
    expect(active.has("advanced_path")).toBe(true);
  });

  it("activates no conditional nodes when context does not match any", () => {
    const active = resolveActiveNodes(graphWithWhen, { mode: "unknown" });
    expect(active.has("root")).toBe(true);
    expect(active.has("basic_path")).toBe(false);
    expect(active.has("advanced_path")).toBe(false);
  });
});
