import type { OperationEdge, OperationPort } from "@markartland/shared";
import { BudgetViewSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type AdmissionCheckInput,
  type BudgetCheckInput,
  type CallPolicyInput,
  type UserPermissions,
  checkBudgetAvailability,
  checkEdgeConnectability,
  checkOperationAdmission,
  checkOperationCallability,
  evaluateCallPolicy,
  validateEdgeConnectivity,
} from "./operationAdmission";

const defaultPermissions: UserPermissions = {
  userId: "usr_1",
  projectRole: "editor",
  allowedOperationKinds: ["image.generate", "video.generate", "compose"],
  allowedCategories: ["operation", "workflow", "gate"],
  canExecute: true,
  canEdit: true,
  canDelete: false,
  budgetApprovalLimit: 10000,
};

const emptyPermissions: UserPermissions = {
  userId: "usr_2",
  projectRole: "viewer",
  allowedOperationKinds: [],
  allowedCategories: [],
  canExecute: false,
  canEdit: false,
  canDelete: false,
  budgetApprovalLimit: 0,
};

const defaultBudgetView = BudgetViewSchema.parse({
  currency: "USD",
  reservedMinor: 1000,
  actualMinor: 500,
  releasedMinor: 0,
  hasUnknownAmount: false,
  authorizationMinor: 50000,
});

describe("operationAdmission", () => {
  describe("checkEdgeConnectability", () => {
    it("allows valid depends_on edges between executable nodes", () => {
      const result = checkEdgeConnectability({
        edgeType: "depends_on",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: null,
        targetPort: null,
      });
      expect(result.connectable).toBe(true);
      expect(result.issues).toEqual([]);
    });

    it("rejects self-loop edges", () => {
      const result = checkEdgeConnectability({
        edgeType: "depends_on",
        sourceNodeId: "op_a",
        targetNodeId: "op_a",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: null,
        targetPort: null,
      });
      expect(result.connectable).toBe(false);
      expect(result.issues).toContain("Self-loop edges are not allowed");
    });

    it("rejects execution edges from non-executable categories", () => {
      const result = checkEdgeConnectability({
        edgeType: "data",
        sourceNodeId: "res_01",
        targetNodeId: "op_a",
        sourceCategory: "resource",
        targetCategory: "operation",
        sourcePort: null,
        targetPort: null,
      });
      expect(result.connectable).toBe(false);
      expect(result.issues.length).toBeGreaterThan(0);
    });

    it("validates port directions for data edges", () => {
      const result = checkEdgeConnectability({
        edgeType: "data",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: { portId: "p_in", mediaType: "image", direction: "input" },
        targetPort: { portId: "p_out", mediaType: "image", direction: "output" },
      });
      expect(result.connectable).toBe(false);
      expect(result.issues.some((i) => i.includes("output"))).toBe(true);
    });

    it("validates media type compatibility for data edges", () => {
      const result = checkEdgeConnectability({
        edgeType: "data",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: { portId: "p_out", mediaType: "image", direction: "output" },
        targetPort: { portId: "p_in", mediaType: "video", direction: "input" },
      });
      expect(result.connectable).toBe(false);
      expect(result.issues.some((i) => i.includes("Media type"))).toBe(true);
    });

    it("allows media type compatibility with 'any' type", () => {
      const result = checkEdgeConnectability({
        edgeType: "data",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: { portId: "p_out", mediaType: "image", direction: "output" },
        targetPort: { portId: "p_in", mediaType: "any", direction: "input" },
      });
      expect(result.connectable).toBe(true);
    });

    it("rejects contains edges from non-workflow sources", () => {
      const result = checkEdgeConnectability({
        edgeType: "contains",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        sourceCategory: "operation",
        targetCategory: "operation",
        sourcePort: null,
        targetPort: null,
      });
      expect(result.connectable).toBe(false);
      expect(result.issues.some((i) => i.includes("workflow"))).toBe(true);
    });
  });

  describe("checkOperationCallability", () => {
    it("allows callable operations with proper permissions", () => {
      const result = checkOperationCallability({
        permissions: defaultPermissions,
        capabilityVariant: {
          variantId: "var_01",
          operationKind: "image.generate",
          requiredInputPorts: [],
          outputPortIds: [],
        },
        operationKind: "image.generate",
        operationCategory: "operation",
        estimatedCostMinor: 100,
      });
      expect(result.callable).toBe(true);
      expect(result.issues).toEqual([]);
    });

    it("rejects non-executable categories", () => {
      const result = checkOperationCallability({
        permissions: defaultPermissions,
        capabilityVariant: null,
        operationKind: null,
        operationCategory: "resource",
        estimatedCostMinor: 0,
      });
      expect(result.callable).toBe(false);
      expect(result.issues.some((i) => i.includes("not callable"))).toBe(true);
    });

    it("rejects when user lacks execute permission", () => {
      const result = checkOperationCallability({
        permissions: emptyPermissions,
        capabilityVariant: {
          variantId: "var_01",
          operationKind: "image.generate",
          requiredInputPorts: [],
          outputPortIds: [],
        },
        operationKind: "image.generate",
        operationCategory: "operation",
        estimatedCostMinor: 0,
      });
      expect(result.callable).toBe(false);
      expect(result.issues.some((i) => i.includes("execute"))).toBe(true);
    });

    it("rejects disallowed operation kinds", () => {
      const result = checkOperationCallability({
        permissions: defaultPermissions,
        capabilityVariant: null,
        operationKind: "tts",
        operationCategory: "operation",
        estimatedCostMinor: 0,
      });
      expect(result.callable).toBe(false);
      expect(result.issues.some((i) => i.includes("not in the user's allowed list"))).toBe(true);
    });

    it("rejects when capability variant does not match operation kind", () => {
      const result = checkOperationCallability({
        permissions: defaultPermissions,
        capabilityVariant: {
          variantId: "var_01",
          operationKind: "video.generate",
          requiredInputPorts: [],
          outputPortIds: [],
        },
        operationKind: "image.generate",
        operationCategory: "operation",
        estimatedCostMinor: 0,
      });
      expect(result.callable).toBe(false);
    });

    it("rejects cost exceeding user's budget approval limit", () => {
      const result = checkOperationCallability({
        permissions: defaultPermissions,
        capabilityVariant: null,
        operationKind: null,
        operationCategory: "operation",
        estimatedCostMinor: 999999,
      });
      expect(result.callable).toBe(false);
    });
  });

  describe("checkOperationAdmission", () => {
    it("combines connectivity and callability checks", () => {
      const input: AdmissionCheckInput = {
        sourceCategory: "operation",
        targetCategory: "operation",
        operationKind: "image.generate",
        estimatedCostMinor: 0,
        nodeCount: 2,
        edgeCount: 1,
        workflowId: "wf_01",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        edgeType: "data",
        sourcePort: { portId: "p_out", mediaType: "image", direction: "output" },
        targetPort: { portId: "p_in", mediaType: "image", direction: "input" },
        capabilityVariant: {
          variantId: "var_01",
          operationKind: "image.generate",
          requiredInputPorts: [],
          outputPortIds: [],
        },
        permissions: defaultPermissions,
        scenarioConstraints: null,
      };

      const result = checkOperationAdmission(input);
      expect(result.connectivity.connectable).toBe(true);
      expect(result.callability.callable).toBe(true);
    });

    it("can return connectable but not callable", () => {
      const input: AdmissionCheckInput = {
        sourceCategory: "operation",
        targetCategory: "operation",
        operationKind: "image.generate",
        estimatedCostMinor: 0,
        nodeCount: 2,
        edgeCount: 1,
        workflowId: "wf_01",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        edgeType: "depends_on",
        sourcePort: null,
        targetPort: null,
        capabilityVariant: null,
        permissions: emptyPermissions,
        scenarioConstraints: null,
      };

      const result = checkOperationAdmission(input);
      // depends_on edges are always connectable between operations
      expect(result.connectivity.connectable).toBe(true);
      // but user with no execute permission cannot call
      expect(result.callability.callable).toBe(false);
    });
  });

  describe("evaluateCallPolicy", () => {
    it("permits calls within user's allowed operations", () => {
      const input: CallPolicyInput = {
        workflowId: "wf_01",
        callerUserId: "usr_1",
        operationKind: "image.generate",
        category: "operation",
        variantId: "var_01",
        bindingId: "bind_01",
        estimatedCostMinor: 100,
        requiresApproval: false,
        permissions: defaultPermissions,
      };

      const result = evaluateCallPolicy(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.allowed).toBe(true);
      }
    });

    it("blocks calls when user lacks permissions", () => {
      const input: CallPolicyInput = {
        workflowId: "wf_01",
        callerUserId: "usr_2",
        operationKind: "image.generate",
        category: "operation",
        estimatedCostMinor: 0,
        requiresApproval: false,
        permissions: emptyPermissions,
      };

      const result = evaluateCallPolicy(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.allowed).toBe(false);
        expect(result.value.reasons.length).toBeGreaterThan(0);
      }
    });

    it("flags approval requirement when cost exceeds limit", () => {
      const input: CallPolicyInput = {
        workflowId: "wf_01",
        callerUserId: "usr_1",
        operationKind: "image.generate",
        category: "operation",
        estimatedCostMinor: 50000,
        requiresApproval: false,
        permissions: {
          ...defaultPermissions,
          budgetApprovalLimit: 1000,
        },
      };

      const result = evaluateCallPolicy(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.allowed).toBe(false);
        expect(result.value.requiresApproval).toBe(true);
        expect(result.value.approvalDeadlineMs).not.toBeNull();
      }
    });
  });

  describe("checkBudgetAvailability", () => {
    it("approves when budget is sufficient", () => {
      const input: BudgetCheckInput = {
        workflowId: "wf_01",
        estimatedCostMinor: 500,
        budgetView: defaultBudgetView,
        hardCapMinor: 50000,
      };

      const result = checkBudgetAvailability(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.sufficient).toBe(true);
        expect(result.value.issues).toEqual([]);
      }
    });

    it("rejects when budget exceeds hard cap", () => {
      const input: BudgetCheckInput = {
        workflowId: "wf_01",
        estimatedCostMinor: 100000,
        budgetView: defaultBudgetView,
        hardCapMinor: 50000,
      };

      const result = checkBudgetAvailability(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.sufficient).toBe(false);
        expect(result.value.issues.length).toBeGreaterThan(0);
      }
    });

    it("rejects unknown amounts with a hard cap", () => {
      const input: BudgetCheckInput = {
        workflowId: "wf_01",
        estimatedCostMinor: 100,
        budgetView: {
          ...defaultBudgetView,
          hasUnknownAmount: true,
        },
        hardCapMinor: 50000,
      };

      const result = checkBudgetAvailability(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.sufficient).toBe(false);
      }
    });

    it("approves when there is no hard cap (null)", () => {
      const input: BudgetCheckInput = {
        workflowId: "wf_01",
        estimatedCostMinor: 500,
        budgetView: defaultBudgetView,
        hardCapMinor: null,
      };

      const result = checkBudgetAvailability(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.sufficient).toBe(true);
        expect(result.value.remainingBudget).toBeNull();
      }
    });

    it("computes remaining budget correctly", () => {
      const input: BudgetCheckInput = {
        workflowId: "wf_01",
        estimatedCostMinor: 500,
        budgetView: defaultBudgetView,
        hardCapMinor: 50000,
      };

      const result = checkBudgetAvailability(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        // committed = 1000 + 500 = 1500; remaining = 50000 - 1500 - 500 = 48000
        expect(result.value.remainingBudget).toBe(48000);
      }
    });
  });

  describe("validateEdgeConnectivity", () => {
    it("returns empty issues for valid edges", () => {
      const sourcePort: OperationPort = {
        portId: "p_out",
        direction: "output",
        mediaType: "image",
        label: "",
        description: "",
        cardinality: 1,
        required: false,
        ordinal: 0,
      };
      const targetPort: OperationPort = {
        portId: "p_in",
        direction: "input",
        mediaType: "image",
        label: "",
        description: "",
        cardinality: 1,
        required: true,
        ordinal: 0,
      };
      const edge: OperationEdge = {
        id: "edge_01",
        type: "data",
        sourceNodeId: "op_a",
        sourcePortId: "p_out",
        targetNodeId: "op_b",
        targetPortId: "p_in",
        condition: null,
        label: "",
        ordinal: 0,
      };

      const issues = validateEdgeConnectivity(edge, sourcePort, targetPort);
      expect(issues).toEqual([]);
    });

    it("detects self-loop edges", () => {
      const edge: OperationEdge = {
        id: "edge_self",
        type: "depends_on",
        sourceNodeId: "op_a",
        sourcePortId: null,
        targetNodeId: "op_a",
        targetPortId: null,
        condition: null,
        label: "",
        ordinal: 0,
      };

      const issues = validateEdgeConnectivity(edge, null, null);
      expect(issues).toContain("Self-loop edges are not allowed");
    });
  });
});
it("regression: explicit approval requirement prevents dispatch", () => {
  const result = evaluateCallPolicy({
    workflowId: "w",
    callerUserId: defaultPermissions.userId,
    operationKind: "image.generate",
    category: "operation",
    requiresApproval: true,
    permissions: defaultPermissions,
  });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.allowed).toBe(false);
    expect(result.value.requiresApproval).toBe(true);
  }
});
it("regression: resource output may feed an operation without making resource executable", () => {
  expect(
    checkEdgeConnectability({
      edgeType: "data",
      sourceNodeId: "r",
      targetNodeId: "o",
      sourceCategory: "resource",
      targetCategory: "operation",
      sourcePort: { portId: "out", mediaType: "image", direction: "output" },
      targetPort: { portId: "in", mediaType: "image", direction: "input" },
    }).connectable,
  ).toBe(true);
});
