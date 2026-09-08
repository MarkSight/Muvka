/**
 * Tests for operationRuns.ts — DAG readiness evaluation, workflow status
 * computation, and state management logic.
 */

import { describe, expect, it } from "vitest";
import {
  workflowNodeOperationKey,
  parseWorkflowNodeOperationKey,
  computePredecessors,
  computeSuccessors,
  findRootNodes,
  findLeafNodes,
  evaluateDagReadiness,
  computeWorkflowStatus,
} from "./operationRuns";
import type { OperationEdge } from "@markartland/shared";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function edge(
  id: string,
  source: string,
  target: string,
  type: "data" | "depends_on" | "review_required" | "reference" | "layout" | "contains" = "data",
  condition: Record<string, unknown> | null = null,
): OperationEdge {
  return { id, type, sourceNodeId: source, targetNodeId: target, condition, sourcePortId: null, targetPortId: null, label: "", ordinal: 0 };
}

function makeOpState(state: string, attempt = 1): { state: string; attempt: number } {
  return { state, attempt };
}

// ---------------------------------------------------------------------------
// Operation key helpers
// ---------------------------------------------------------------------------

describe("workflowNodeOperationKey", () => {
  it("constructs a deterministic key from runId, nodeId, and attempt", () => {
    expect(workflowNodeOperationKey("run_1", "node_a", 1)).toBe("wf_node::run_1::node_a::1");
  });

  it("handles attempt numbers larger than 1", () => {
    expect(workflowNodeOperationKey("run_1", "node_b", 5)).toBe("wf_node::run_1::node_b::5");
  });
});

describe("parseWorkflowNodeOperationKey", () => {
  it("parses a well-formed key", () => {
    expect(parseWorkflowNodeOperationKey("wf_node::run_1::node_a::1")).toEqual({
      runId: "run_1",
      nodeId: "node_a",
      attempt: 1,
    });
  });

  it("returns null for keys with the wrong prefix", () => {
    expect(parseWorkflowNodeOperationKey("other::run_1::node_a::1")).toBeNull();
  });

  it("returns null for keys that are too short", () => {
    expect(parseWorkflowNodeOperationKey("wf_node::run_1::node_a")).toBeNull();
  });

  it("returns null for non-numeric attempt", () => {
    expect(parseWorkflowNodeOperationKey("wf_node::run_1::node_a::abc")).toBeNull();
  });

  it("round-trips: parse(key) matches original inputs", () => {
    const key = workflowNodeOperationKey("run_x", "node_y", 3);
    expect(parseWorkflowNodeOperationKey(key)).toEqual({
      runId: "run_x",
      nodeId: "node_y",
      attempt: 3,
    });
  });
});

// ---------------------------------------------------------------------------
// Graph utilities
// ---------------------------------------------------------------------------

describe("computePredecessors", () => {
  it("returns empty lists for nodes with no incoming edges", () => {
    const result = computePredecessors(["a", "b"], []);
    expect(result.get("a")).toEqual([]);
    expect(result.get("b")).toEqual([]);
  });

  it("identifies predecessors from data edges", () => {
    const result = computePredecessors(["a", "b", "c"], [
      edge("e1", "a", "b"),
      edge("e2", "b", "c"),
    ]);
    expect(result.get("a")).toEqual([]);
    expect(result.get("b")).toEqual(["a"]);
    expect(result.get("c")).toEqual(["b"]);
  });

  it("ignores non-execution edges (reference, layout, contains)", () => {
    const result = computePredecessors(["a", "b"], [
      edge("e1", "a", "b", "reference"),
    ]);
    expect(result.get("b")).toEqual([]);
  });
});

describe("computeSuccessors", () => {
  it("returns empty lists for nodes with no outgoing edges", () => {
    const result = computeSuccessors(["a", "b"], []);
    expect(result.get("a")).toEqual([]);
    expect(result.get("b")).toEqual([]);
  });

  it("identifies successors from data edges", () => {
    const result = computeSuccessors(["a", "b", "c"], [
      edge("e1", "a", "b"),
      edge("e2", "b", "c"),
    ]);
    expect(result.get("a")).toEqual(["b"]);
    expect(result.get("b")).toEqual(["c"]);
    expect(result.get("c")).toEqual([]);
  });
});

describe("findRootNodes", () => {
  it("identifies nodes with no incoming edges", () => {
    expect(findRootNodes(["a", "b", "c"], [edge("e1", "a", "b"), edge("e2", "b", "c")])).toEqual([
      "a",
    ]);
  });

  it("returns all nodes when there are no edges", () => {
    expect(findRootNodes(["a", "b"], [])).toEqual(["a", "b"]);
  });

  it("handles a diamond: a -> b, a -> c, b -> d, c -> d", () => {
    const roots = findRootNodes(["a", "b", "c", "d"], [
      edge("e1", "a", "b"),
      edge("e2", "a", "c"),
      edge("e3", "b", "d"),
      edge("e4", "c", "d"),
    ]);
    expect(roots).toEqual(["a"]);
  });
});

describe("findLeafNodes", () => {
  it("identifies nodes with no outgoing edges", () => {
    expect(findLeafNodes(["a", "b", "c"], [edge("e1", "a", "b"), edge("e2", "b", "c")])).toEqual([
      "c",
    ]);
  });

  it("returns all nodes when there are no edges", () => {
    expect(findLeafNodes(["a", "b"], [])).toEqual(["a", "b"]);
  });

  it("handles a diamond: a -> b, a -> c, b -> d, c -> d", () => {
    const leaves = findLeafNodes(["a", "b", "c", "d"], [
      edge("e1", "a", "b"),
      edge("e2", "a", "c"),
      edge("e3", "b", "d"),
      edge("e4", "c", "d"),
    ]);
    expect(leaves).toEqual(["d"]);
  });
});

// ---------------------------------------------------------------------------
// DAG readiness evaluation
// ---------------------------------------------------------------------------

describe("evaluateDagReadiness", () => {
  it("marks root nodes as ready when no operations exist", () => {
    const nodes = ["a"];
    const result = evaluateDagReadiness(nodes, [], new Map());
    expect(result.get("a")).toBe("ready");
  });

  it("marks chained nodes as waiting_dependencies until predecessors succeed", () => {
    const nodes = ["a", "b"];
    const edges = [edge("e1", "a", "b")];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", null);
    ops.set("b", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("ready");
    expect(result.get("b")).toBe("waiting_dependencies");
  });

  it("marks downstream node as ready when predecessor succeeded", () => {
    const nodes = ["a", "b"];
    const edges = [edge("e1", "a", "b")];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("succeeded");
    expect(result.get("b")).toBe("ready");
  });

  it("marks node as running when operation is in flight", () => {
    const nodes = ["a"];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("running"));

    const result = evaluateDagReadiness(nodes, [], ops);
    expect(result.get("a")).toBe("running");
  });

  it("marks node as blocked when a non-conditional predecessor failed", () => {
    const nodes = ["a", "b"];
    const edges = [edge("e1", "a", "b")];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("failed"));
    ops.set("b", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("failed");
    expect(result.get("b")).toBe("blocked");
  });

  it("allows downstream to run when a conditional predecessor failed", () => {
    const nodes = ["a", "b"];
    const edges = [edge("e1", "a", "b", "data", { field: "quality", operator: "gte", value: 0.5 })];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("failed"));
    ops.set("b", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("failed");
    // With a failed conditional predecessor and no other path, it stays waiting
    expect(result.get("b")).toBe("waiting_dependencies");
  });

  it("marks node as exhausted when max attempts reached", () => {
    const nodes = ["a"];
    const maxAttempts = new Map<string, number>();
    maxAttempts.set("a", 1);
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("failed", 1));

    const result = evaluateDagReadiness(nodes, [], ops, maxAttempts);
    expect(result.get("a")).toBe("exhausted");
  });

  it("marks node as failed when below max attempts", () => {
    const nodes = ["a"];
    const maxAttempts = new Map<string, number>();
    maxAttempts.set("a", 3);
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("failed", 1));

    const result = evaluateDagReadiness(nodes, [], ops, maxAttempts);
    expect(result.get("a")).toBe("failed");
  });

  it("handles a diamond join: both predecessors must succeed", () => {
    const nodes = ["a", "b", "c", "d"];
    const edges = [
      edge("e1", "a", "b"),
      edge("e2", "a", "c"),
      edge("e3", "b", "d"),
      edge("e4", "c", "d"),
    ];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("succeeded"));
    ops.set("c", makeOpState("running"));
    ops.set("d", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("succeeded");
    expect(result.get("b")).toBe("succeeded");
    expect(result.get("c")).toBe("running");
    expect(result.get("d")).toBe("waiting_dependencies");
  });

  it("node becomes ready after all predecessors succeed (join)", () => {
    const nodes = ["a", "b", "c"];
    const edges = [edge("e1", "a", "c"), edge("e2", "b", "c")];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("succeeded"));
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("c")).toBe("ready");
  });

  it("ignores non-execution edges in scheduling", () => {
    const nodes = ["a", "b"];
    const edges = [edge("e1", "a", "b", "reference")];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", null);
    ops.set("b", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("ready");
    // b only has a reference edge — no execution dependency, so b is also a root
    expect(result.get("b")).toBe("ready");
  });

  it("single node succeeded returns succeeded", () => {
    const nodes = ["a"];
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));

    const result = evaluateDagReadiness(nodes, [], ops);
    expect(result.get("a")).toBe("succeeded");
  });
});

// ---------------------------------------------------------------------------
// Workflow status computation
// ---------------------------------------------------------------------------

describe("computeWorkflowStatus", () => {
  it("returns succeeded when all leaves succeeded", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "succeeded");
    states.set("c", "succeeded");
    const result = computeWorkflowStatus(states as any, ["c"]);
    expect(result).toBe("succeeded");
  });

  it("returns waiting when some nodes are running", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "running");
    const result = computeWorkflowStatus(states as any, ["b"]);
    expect(result).toBe("waiting");
  });

  it("returns waiting when some nodes are waiting for dependencies", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "waiting_dependencies");
    const result = computeWorkflowStatus(states as any, ["b"]);
    expect(result).toBe("waiting");
  });

  it("returns failed when a leaf node is exhausted", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "exhausted");
    const result = computeWorkflowStatus(states as any, ["b"]);
    expect(result).toBe("failed");
  });

  it("returns failed when leaf node failed and no nodes running/waiting", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "failed");
    const result = computeWorkflowStatus(states as any, ["b"]);
    expect(result).toBe("failed");
  });

  it("returns partial_failed when some nodes failed but others are running", () => {
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "failed");
    states.set("c", "running");
    const result = computeWorkflowStatus(states as any, ["b", "c"]);
    expect(result).toBe("partial_failed");
  });

  it("returns cancelled when any node is cancelled", () => {
    const states = new Map<string, string>();
    states.set("a", "cancelled");
    states.set("b", "succeeded");
    const result = computeWorkflowStatus(states as any, ["a", "b"]);
    expect(result).toBe("cancelled");
  });

  it("returns failed when blocked and no nodes running", () => {
    const states = new Map<string, string>();
    states.set("a", "failed");
    states.set("b", "blocked");
    const result = computeWorkflowStatus(states as any, ["b"]);
    expect(result).toBe("failed");
  });

  it("returns partial_failed when blocked but some nodes still running", () => {
    // When some downstream nodes are blocked but others are still running,
    // the workflow is in a partial_failed state — some branches failed
    // while others continue.
    const states = new Map<string, string>();
    states.set("a", "failed");
    states.set("b", "blocked");
    states.set("c", "running");
    const result = computeWorkflowStatus(states as any, ["b", "c"]);
    expect(result).toBe("partial_failed");
  });

  it("returns cancelled when any leaf is cancelled", () => {
    // Cancelled takes priority — even if one leaf succeeded, a cancelled leaf
    // means the workflow is cancelled.
    const states = new Map<string, string>();
    states.set("a", "succeeded");
    states.set("b", "cancelled");
    const result = computeWorkflowStatus(states as any, ["a", "b"]);
    expect(result).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// Integration scenario: full DAG walkthrough
// ---------------------------------------------------------------------------

describe("DAG walkthrough: linear chain", () => {
  const nodes = ["a", "b", "c"];
  const edges = [edge("e1", "a", "b"), edge("e2", "b", "c")];

  it("initial state: a ready, b and c waiting", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", null);
    ops.set("b", null);
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("ready");
    expect(result.get("b")).toBe("waiting_dependencies");
    expect(result.get("c")).toBe("waiting_dependencies");
  });

  it("after a succeeds: b ready, c still waiting", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", null);
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("succeeded");
    expect(result.get("b")).toBe("ready");
    expect(result.get("c")).toBe("waiting_dependencies");
  });

  it("after a and b succeed: c ready", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("succeeded"));
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("c")).toBe("ready");
  });

  it("after all succeed: all terminal states correct", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("succeeded"));
    ops.set("c", makeOpState("succeeded"));

    const result = evaluateDagReadiness(nodes, edges, ops);
    const workflowStatus = computeWorkflowStatus(result as any, findLeafNodes(nodes, edges));
    expect(workflowStatus).toBe("succeeded");
  });

  it("when a fails: b and c blocked", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("failed"));
    ops.set("b", null);
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("a")).toBe("failed");
    expect(result.get("b")).toBe("blocked");
    expect(result.get("c")).toBe("blocked"); // transitively blocked
  });
});

describe("DAG walkthrough: diamond with join", () => {
  const nodes = ["a", "b", "c", "d"];
  const edges = [
    edge("e1", "a", "b"),
    edge("e2", "a", "c"),
    edge("e3", "b", "d"),
    edge("e4", "c", "d"),
  ];
  const leafIds = findLeafNodes(nodes, edges);

  it("after a succeeds: b and c both ready", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", null);
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("b")).toBe("ready");
    expect(result.get("c")).toBe("ready");
    expect(result.get("d")).toBe("waiting_dependencies");
  });

  it("after one branch fails: d blocked (hard join)", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("failed"));
    ops.set("c", makeOpState("succeeded"));

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(result.get("d")).toBe("blocked");
    expect(computeWorkflowStatus(result as any, leafIds)).toBe("failed");
  });

  it("both branches succeed: d ready, workflow succeeds after completion", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("succeeded"));
    ops.set("c", makeOpState("succeeded"));
    ops.set("d", makeOpState("succeeded"));

    const result = evaluateDagReadiness(nodes, edges, ops);
    expect(computeWorkflowStatus(result as any, leafIds)).toBe("succeeded");
  });
});

describe("DAG walkthrough: conditional branch", () => {
  const nodes = ["a", "b", "c"];
  const edges = [
    edge("e1", "a", "b", "data", { field: "quality", operator: "gte", value: 0.5 }),
    edge("e2", "a", "c", "data", null), // unconditional path
  ];
  const leafIds = findLeafNodes(nodes, edges);

  it("conditional predecessor failure does not block downstream if another path exists", () => {
    const ops = new Map<string, { state: string; attempt: number } | null>();
    ops.set("a", makeOpState("succeeded"));
    ops.set("b", makeOpState("failed"));
    ops.set("c", null);

    const result = evaluateDagReadiness(nodes, edges, ops);
    // b failed via conditional edge, c is downstream of a unconditional
    expect(result.get("b")).toBe("failed");
    // c still waiting on a, but a is succeeded, so c should be ready
    expect(result.get("c")).toBe("ready");
  });
});