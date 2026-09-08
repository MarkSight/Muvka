import { describe, expect, it } from "vitest";
import {
  type OperationEdge,
  OperationEdgeSchema,
  OperationGraphDefinitionSchema,
  detectCycle,
  findDanglingReferences,
  findMultiplicityViolations,
  isExecutionEdge,
  validateOperationGraph,
  validatePortCompatibility,
} from "../operationGraph.js";
import { type OperationNode, OperationNodeSchema, OperationPortSchema } from "../operationNode.js";

describe("OperationGraph", () => {
  describe("OperationEdgeSchema", () => {
    it("parses a data edge", () => {
      const result = OperationEdgeSchema.safeParse({
        id: "e_01",
        type: "data",
        sourceNodeId: "op_01",
        targetNodeId: "op_02",
      });
      expect(result.success).toBe(true);
    });

    it("parses a containment edge", () => {
      const result = OperationEdgeSchema.safeParse({
        id: "e_02",
        type: "contains",
        sourceNodeId: "wf_01",
        targetNodeId: "op_01",
      });
      expect(result.success).toBe(true);
    });

    it("parses a conditional edge", () => {
      const result = OperationEdgeSchema.safeParse({
        id: "e_03",
        type: "data",
        sourceNodeId: "op_01",
        targetNodeId: "op_02",
        condition: { field: "quality_score", operator: "gte", value: 0.8 },
      });
      expect(result.success).toBe(true);
    });

    it("rejects non-existent edge type", () => {
      const result = OperationEdgeSchema.safeParse({
        id: "e_bad",
        type: "magic",
        sourceNodeId: "a",
        targetNodeId: "b",
      });
      expect(result.success).toBe(false);
    });
  });

  describe("isExecutionEdge", () => {
    it("returns true for data, depends_on, and review_required", () => {
      expect(isExecutionEdge("data")).toBe(true);
      expect(isExecutionEdge("depends_on")).toBe(true);
      expect(isExecutionEdge("review_required")).toBe(true);
    });

    it("returns false for contains, reference, and layout", () => {
      expect(isExecutionEdge("contains")).toBe(false);
      expect(isExecutionEdge("reference")).toBe(false);
      expect(isExecutionEdge("layout")).toBe(false);
    });
  });

  describe("detectCycle", () => {
    it("passes a DAG with no cycles", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({ id: "e1", type: "data", sourceNodeId: "a", targetNodeId: "b" }),
        OperationEdgeSchema.parse({ id: "e2", type: "data", sourceNodeId: "b", targetNodeId: "c" }),
      ];
      const result = detectCycle(["a", "b", "c"], edges);
      expect(result.valid).toBe(true);
    });

    it("detects a simple cycle (H05)", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({ id: "e1", type: "data", sourceNodeId: "a", targetNodeId: "b" }),
        OperationEdgeSchema.parse({ id: "e2", type: "data", sourceNodeId: "b", targetNodeId: "a" }),
      ];
      const result = detectCycle(["a", "b"], edges);
      expect(result.valid).toBe(false);
      expect(result.issues[0]!.code).toBe("cycle_detected");
    });

    it("ignores non-execution edges for cycle detection", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({
          id: "e1",
          type: "contains",
          sourceNodeId: "wf_01",
          targetNodeId: "op_01",
        }),
        OperationEdgeSchema.parse({
          id: "e2",
          type: "contains",
          sourceNodeId: "op_01",
          targetNodeId: "wf_01",
        }),
      ];
      const result = detectCycle(["wf_01", "op_01"], edges);
      expect(result.valid).toBe(true);
    });
  });

  describe("findDanglingReferences", () => {
    it("finds dangling source node", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({
          id: "e1",
          type: "data",
          sourceNodeId: "missing",
          targetNodeId: "b",
        }),
      ];
      const issues = findDanglingReferences(["b"], edges);
      expect(issues).toHaveLength(1);
      expect(issues[0]!.code).toBe("dangling_source");
    });

    it("finds dangling target node", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({
          id: "e1",
          type: "data",
          sourceNodeId: "a",
          targetNodeId: "missing",
        }),
      ];
      const issues = findDanglingReferences(["a"], edges);
      expect(issues).toHaveLength(1);
      expect(issues[0]!.code).toBe("dangling_target");
    });
  });

  describe("validatePortCompatibility", () => {
    it("passes compatible ports", () => {
      const edge = OperationEdgeSchema.parse({
        id: "e1",
        type: "data",
        sourceNodeId: "a",
        sourcePortId: "out",
        targetNodeId: "b",
        targetPortId: "in",
      });
      const sourcePort = OperationPortSchema.parse({
        portId: "out",
        direction: "output",
        mediaType: "image",
      });
      const targetPort = OperationPortSchema.parse({
        portId: "in",
        direction: "input",
        mediaType: "image",
      });
      const issue = validatePortCompatibility(edge, sourcePort, targetPort);
      expect(issue).toBeNull();
    });

    it("rejects media type mismatch", () => {
      const edge = OperationEdgeSchema.parse({
        id: "e1",
        type: "data",
        sourceNodeId: "a",
        sourcePortId: "out",
        targetNodeId: "b",
        targetPortId: "in",
      });
      const sourcePort = OperationPortSchema.parse({
        portId: "out",
        direction: "output",
        mediaType: "image",
      });
      const targetPort = OperationPortSchema.parse({
        portId: "in",
        direction: "input",
        mediaType: "video",
      });
      const issue = validatePortCompatibility(edge, sourcePort, targetPort);
      expect(issue).not.toBeNull();
      expect(issue!.code).toBe("port_media_type_mismatch");
    });

    it("allows 'any' to match any type", () => {
      const edge = OperationEdgeSchema.parse({
        id: "e1",
        type: "data",
        sourceNodeId: "a",
        sourcePortId: "out",
        targetNodeId: "b",
        targetPortId: "in",
      });
      const sourcePort = OperationPortSchema.parse({
        portId: "out",
        direction: "output",
        mediaType: "any",
      });
      const targetPort = OperationPortSchema.parse({
        portId: "in",
        direction: "input",
        mediaType: "video",
      });
      const issue = validatePortCompatibility(edge, sourcePort, targetPort);
      expect(issue).toBeNull();
    });
  });

  describe("findMultiplicityViolations", () => {
    it("detects self-loop", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({ id: "e1", type: "data", sourceNodeId: "a", targetNodeId: "a" }),
      ];
      const issues = findMultiplicityViolations(edges);
      expect(issues).toHaveLength(1);
      expect(issues[0]!.code).toBe("self_loop");
    });

    it("detects duplicate containment", () => {
      const edges: OperationEdge[] = [
        OperationEdgeSchema.parse({
          id: "e1",
          type: "contains",
          sourceNodeId: "wf_01",
          targetNodeId: "op_01",
        }),
        OperationEdgeSchema.parse({
          id: "e2",
          type: "contains",
          sourceNodeId: "wf_01",
          targetNodeId: "op_01",
        }),
      ];
      const issues = findMultiplicityViolations(edges);
      expect(issues).toHaveLength(1);
      expect(issues[0]!.code).toBe("duplicate_containment");
    });
  });

  describe("validateOperationGraph", () => {
    it("validates a complete valid graph", () => {
      const nodeA: OperationNode = OperationNodeSchema.parse({ id: "wf_01", category: "workflow" });
      const nodeB: OperationNode = OperationNodeSchema.parse({
        id: "op_01",
        category: "operation",
        kind: "image.generate",
      });
      const graph = OperationGraphDefinitionSchema.parse({
        workflowId: "wf_01",
        nodes: ["wf_01", "op_01"],
        edges: [{ id: "e1", type: "contains", sourceNodeId: "wf_01", targetNodeId: "op_01" }],
      });
      const nodeMap = new Map<string, OperationNode>([
        ["wf_01", nodeA],
        ["op_01", nodeB],
      ]);
      const result = validateOperationGraph(graph, nodeMap);
      expect(result.valid).toBe(true);
      expect(result.issues).toHaveLength(0);
    });

    it("rejects graph with missing nodes", () => {
      const graph = OperationGraphDefinitionSchema.parse({
        workflowId: "wf_01",
        nodes: ["wf_01"],
        edges: [{ id: "e1", type: "data", sourceNodeId: "a", targetNodeId: "b" }],
      });
      const nodeMap = new Map<string, OperationNode>([
        ["wf_01", OperationNodeSchema.parse({ id: "wf_01", category: "workflow" })],
      ]);
      const result = validateOperationGraph(graph, nodeMap);
      expect(result.valid).toBe(false);
      const codes = result.issues.map((i) => i.code);
      expect(codes).toContain("dangling_source");
      expect(codes).toContain("dangling_target");
    });

    it("rejects graph with cycle (H05)", () => {
      const graph = OperationGraphDefinitionSchema.parse({
        workflowId: "wf_01",
        nodes: ["a", "b"],
        edges: [
          { id: "e1", type: "data", sourceNodeId: "a", targetNodeId: "b" },
          { id: "e2", type: "data", sourceNodeId: "b", targetNodeId: "a" },
        ],
      });
      const nodeMap = new Map<string, OperationNode>([
        [
          "a",
          OperationNodeSchema.parse({ id: "a", category: "operation", kind: "image.generate" }),
        ],
        [
          "b",
          OperationNodeSchema.parse({ id: "b", category: "operation", kind: "image.generate" }),
        ],
      ]);
      const result = validateOperationGraph(graph, nodeMap);
      expect(result.valid).toBe(false);
      expect(result.issues.some((i) => i.code === "cycle_detected")).toBe(true);
    });
  });
});
