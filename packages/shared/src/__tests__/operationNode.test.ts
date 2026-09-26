/**
 * 操作节点图（ON）的 schema 与类别校验守护。
 *
 * 守护的契约：节点类别固定为六种；`kind` 必须在已注册的 `OPERATION_KINDS` 内，未知 kind
 * 直接失败（H04 的六类坏输入之一）；端口默认 `cardinality` 为 1 且同一节点内端口 id 唯一；
 * `validateNodeKindCategory` 只放行类别与 kind 匹配的组合，legacy-only 的 kind 仍可解析但
 * 不能被当成可执行类别；同一模型的两种 mode 是两个不同的 `CapabilityVariant`（H15）。
 * fixture 的 `op_01`、`h3://ref2va`、`comfyui://workflow/…` 都是固定字面量。
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md（H04、H15）
 */
import { describe, expect, it } from "vitest";
import {
  CapabilityVariantSchema,
  DeploymentBindingSchema,
  LEGACY_ONLY_KINDS,
  OPERATION_KINDS,
  OPERATION_NODE_CATEGORIES,
  OperationNodeSchema,
  OperationPortSchema,
  OperationRevisionSchema,
  PreparedInvocationSchema,
  isLegacyOnlyKind,
  isOperationCategoryExecutable,
  validateNodeKindCategory,
  validatePortUniqueness,
} from "../operationNode.js";

describe("OperationNode", () => {
  describe("OPERATION_NODE_CATEGORIES", () => {
    it("has six node categories", () => {
      expect(OPERATION_NODE_CATEGORIES).toEqual([
        "workflow",
        "operation",
        "resource",
        "gate",
        "group",
        "note",
      ]);
    });
  });

  describe("OPERATION_KINDS", () => {
    it("includes known operation kinds", () => {
      expect(OPERATION_KINDS).toContain("image.generate");
      expect(OPERATION_KINDS).toContain("video.generate");
      expect(OPERATION_KINDS).toContain("video.generate.native");
      expect(OPERATION_KINDS).toContain("text.generate");
      expect(OPERATION_KINDS).toContain("tts");
      expect(OPERATION_KINDS).toContain("lipsync");
      expect(OPERATION_KINDS).toContain("extract");
      expect(OPERATION_KINDS).toContain("compose");
      expect(OPERATION_KINDS).toContain("quality.check");
      expect(OPERATION_KINDS).toContain("export");
      expect(OPERATION_KINDS).toContain("human.handoff");
    });
  });

  describe("LEGACY_ONLY_KINDS", () => {
    it("contains legacy-only operation kinds", () => {
      expect(LEGACY_ONLY_KINDS).toContain("tts");
      expect(LEGACY_ONLY_KINDS).toContain("lipsync");
    });

    it("does not include native or modern operation kinds", () => {
      expect(LEGACY_ONLY_KINDS).not.toContain("video.generate.native");
      expect(LEGACY_ONLY_KINDS).not.toContain("video.generate");
      expect(LEGACY_ONLY_KINDS).not.toContain("image.generate");
      expect(LEGACY_ONLY_KINDS).not.toContain("text.generate");
    });
  });

  describe("isLegacyOnlyKind", () => {
    it("returns true for legacy kinds", () => {
      expect(isLegacyOnlyKind("tts")).toBe(true);
      expect(isLegacyOnlyKind("lipsync")).toBe(true);
    });

    it("returns false for native and modern kinds", () => {
      expect(isLegacyOnlyKind("video.generate.native")).toBe(false);
      expect(isLegacyOnlyKind("video.generate")).toBe(false);
      expect(isLegacyOnlyKind("image.generate")).toBe(false);
      expect(isLegacyOnlyKind("text.generate")).toBe(false);
    });

    it("returns false for quality check and export kinds", () => {
      expect(isLegacyOnlyKind("assess.quality")).toBe(false);
      expect(isLegacyOnlyKind("export")).toBe(false);
      expect(isLegacyOnlyKind("quality.check")).toBe(false);
    });
  });

  describe("isOperationCategoryExecutable", () => {
    it("returns true for operation, workflow, and gate", () => {
      expect(isOperationCategoryExecutable("operation")).toBe(true);
      expect(isOperationCategoryExecutable("workflow")).toBe(true);
      expect(isOperationCategoryExecutable("gate")).toBe(true);
    });

    it("returns false for resource and group", () => {
      expect(isOperationCategoryExecutable("resource")).toBe(false);
      expect(isOperationCategoryExecutable("group")).toBe(false);
    });
  });

  describe("OperationNodeSchema", () => {
    it("parses a minimal operation node", () => {
      const result = OperationNodeSchema.safeParse({
        id: "op_01",
        category: "operation",
        kind: "image.generate",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.id).toBe("op_01");
        expect(result.data.revision).toBe(0);
        expect(result.data.ports).toEqual([]);
        expect(result.data.maxAttempts).toBe(3);
      }
    });

    it("parses a workflow container node", () => {
      const result = OperationNodeSchema.safeParse({
        id: "wf_01",
        category: "workflow",
        label: "Image generation workflow",
      });
      expect(result.success).toBe(true);
    });

    it("parses a resource reference node", () => {
      const result = OperationNodeSchema.safeParse({
        id: "res_01",
        category: "resource",
        label: "Storyboard reference",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.kind).toBeNull();
      }
    });

    it("rejects unknown category", () => {
      const result = OperationNodeSchema.safeParse({
        id: "bad",
        category: "unknown",
      });
      expect(result.success).toBe(false);
    });

    it("rejects unknown kind", () => {
      const result = OperationNodeSchema.safeParse({
        id: "bad",
        category: "operation",
        kind: "unknown.kind",
      });
      expect(result.success).toBe(false);
    });

    it("parses node with ports", () => {
      const result = OperationNodeSchema.safeParse({
        id: "op_02",
        category: "operation",
        kind: "video.generate",
        ports: [
          { portId: "input_video", direction: "input", mediaType: "video", required: true },
          { portId: "output_video", direction: "output", mediaType: "video" },
        ],
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.ports).toHaveLength(2);
      }
    });

    // H04：坏输入之一——未知 kind 必须被拒
    it("rejects unknown kind (H04)", () => {
      const result = OperationNodeSchema.safeParse({
        id: "bad",
        category: "operation",
        kind: "nonexistent.kind",
      });
      expect(result.success).toBe(false);
    });
  });

  describe("OperationPortSchema", () => {
    it("parses a valid input port", () => {
      const result = OperationPortSchema.safeParse({
        portId: "ref_image",
        direction: "input",
        mediaType: "image",
      });
      expect(result.success).toBe(true);
    });

    it("parses a valid output port", () => {
      const result = OperationPortSchema.safeParse({
        portId: "generated_video",
        direction: "output",
        mediaType: "video",
      });
      expect(result.success).toBe(true);
    });

    it("defaults cardinality to 1", () => {
      const result = OperationPortSchema.safeParse({
        portId: "p1",
        direction: "input",
        mediaType: "image",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.cardinality).toBe(1);
      }
    });
  });

  describe("validateNodeKindCategory", () => {
    it("allows operation with any kind", () => {
      const result = validateNodeKindCategory({ category: "operation", kind: "image.generate" });
      expect(result.ok).toBe(true);
    });

    it("allows null kind for any category", () => {
      const result = validateNodeKindCategory({ category: "resource", kind: null });
      expect(result.ok).toBe(true);
    });

    it("rejects kind on workflow node", () => {
      const result = validateNodeKindCategory({
        category: "workflow",
        kind: "image.generate",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid_input");
      }
    });
  });

  describe("validatePortUniqueness", () => {
    it("passes unique ports", () => {
      const ports = [
        { portId: "in_1", direction: "input" as const, mediaType: "image" as const },
        { portId: "out_1", direction: "output" as const, mediaType: "video" as const },
      ].map((p) => OperationPortSchema.parse(p));
      const result = validatePortUniqueness(ports);
      expect(result.ok).toBe(true);
    });

    it("allows same port id in different directions", () => {
      const ports = [
        { portId: "media", direction: "input" as const, mediaType: "image" as const },
        { portId: "media", direction: "output" as const, mediaType: "video" as const },
      ].map((p) => OperationPortSchema.parse(p));
      const result = validatePortUniqueness(ports);
      expect(result.ok).toBe(true);
    });

    it("rejects duplicate port ids in same direction", () => {
      const ports = [
        { portId: "dup", direction: "input" as const, mediaType: "image" as const },
        { portId: "dup", direction: "input" as const, mediaType: "video" as const },
      ].map((p) => OperationPortSchema.parse(p));
      const result = validatePortUniqueness(ports);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid_input");
      }
    });
  });

  describe("CapabilityVariantSchema", () => {
    it("parses a valid capability variant", () => {
      const result = CapabilityVariantSchema.safeParse({
        variantId: "var_01",
        operationKind: "image.generate",
        modeId: "reference",
        executorRef: "comfyui://workflow/h3_ref2va",
        executorKind: "comfy_workflow",
      });
      expect(result.success).toBe(true);
    });

    // H15：同一模型的不同 mode 是两个不同的 variant
    it("distinguishes two modes of same model (H15)", () => {
      const refMode = CapabilityVariantSchema.parse({
        variantId: "var_ref",
        operationKind: "video.generate",
        modeId: "reference",
        executorRef: "h3://ref2va",
        executorKind: "provider_api",
      });
      const firstLastMode = CapabilityVariantSchema.parse({
        variantId: "var_fl",
        operationKind: "video.generate",
        modeId: "first_last",
        executorRef: "h3://first_last",
        executorKind: "provider_api",
      });
      expect(refMode.variantId).not.toBe(firstLastMode.variantId);
      expect(refMode.modeId).toBe("reference");
      expect(firstLastMode.modeId).toBe("first_last");
    });
  });

  describe("DeploymentBindingSchema", () => {
    it("parses a valid deployment binding", () => {
      const result = DeploymentBindingSchema.safeParse({
        bindingId: "binding_01",
        variantId: "var_01",
        endpointId: "cloud://minimax-h3",
        deploymentVersion: "v2.1.0",
        serviceFamily: "minimax_h3_v2",
      });
      expect(result.success).toBe(true);
    });
  });

  describe("OperationRevisionSchema", () => {
    it("serializes round-trip preserving revision", () => {
      const input = {
        id: "op_rev_01",
        operationId: "op_01",
        revision: 3,
        kind: "image.generate" as const,
        scope: { projectId: "p_01" },
      };
      const parsed = OperationRevisionSchema.parse(input);
      expect(parsed.id).toBe("op_rev_01");
      expect(parsed.revision).toBe(3);
      expect(parsed.kind).toBe("image.generate");
      const json = JSON.parse(JSON.stringify(parsed));
      expect(json.revision).toBe(3);
      expect(json.kind).toBe("image.generate");
    });
  });

  describe("PreparedInvocationSchema", () => {
    it("parses a valid prepared invocation", () => {
      const result = PreparedInvocationSchema.safeParse({
        preparedId: "prep_01",
        attemptId: "att_01",
        fingerprint: "fp_abc123",
        semanticRevisionHash: "hash_def456",
        createdAtMs: 1000,
      });
      expect(result.success).toBe(true);
    });

    it("requires fingerprint", () => {
      const result = PreparedInvocationSchema.safeParse({
        preparedId: "prep_01",
        attemptId: "att_01",
        semanticRevisionHash: "hash_def456",
        createdAtMs: 1000,
      });
      expect(result.success).toBe(false);
    });
  });
});
