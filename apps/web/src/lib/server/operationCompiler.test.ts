import type {
  DeploymentBinding,
  OperationNode,
  PreparedInvocation,
} from "@markartland/shared/operationNode";
import type { MaterialRef } from "@markartland/shared/productionMedia";
import { describe, expect, it } from "vitest";
import {
  type CompileInput,
  compileOperation,
  generateFingerprint,
  resolveMaterialInputs,
} from "./operationCompiler";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeNode(overrides: Partial<OperationNode> = {}): OperationNode {
  const base: OperationNode = {
    id: "op_01",
    revision: 0,
    category: "operation",
    kind: "image.generate",
    workflowId: null,
    label: "Test operation",
    description: "",
    ports: [],
    when: null,
    maxAttempts: 3,
    legacyOnly: false,
  };
  return { ...base, ...overrides };
}

function makeBinding(overrides: Partial<DeploymentBinding> = {}): DeploymentBinding {
  const base: DeploymentBinding = {
    bindingId: "binding_01",
    variantId: "var_01",
    endpointId: "cloud://minimax-h3",
    deploymentVersion: "v2.1.0",
    serviceFamily: "minimax_h3_v2",
    capabilitySnapshot: {},
    reproducibility: "unknown",
    revision: 1,
    active: true,
  };
  return { ...base, ...overrides };
}

function makeMaterialRef(overrides: Partial<MaterialRef> = {}): MaterialRef {
  const base: MaterialRef = {
    materialId: "mat_01",
    modality: "image",
    semanticRole: "identity",
    subjectIds: [],
    required: false,
    order: 0,
  };
  return { ...base, ...overrides };
}

function makeInput(overrides: Partial<CompileInput> = {}): CompileInput {
  const base: CompileInput = {
    node: makeNode(),
    binding: makeBinding(),
    target: { kind: "storyboard", id: "sb_01", revision: 3 },
    promptText: "A cinematic scene with dramatic lighting",
    semanticRevisionHash: "sem_hash_abc123",
    attemptId: "att_01",
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("compileOperation", () => {
  it("returns a valid PreparedInvocation for minimal input", () => {
    const result = compileOperation(makeInput());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const invocation = result.value;
      expect(invocation.preparedId).toMatch(/^prep_/);
      expect(invocation.attemptId).toBe("att_01");
      expect(invocation.fingerprint).toMatch(/^fp_/);
      expect(invocation.semanticRevisionHash).toBe("sem_hash_abc123");
      expect(invocation.schemaVersion).toBe(3);
      expect(invocation.createdAtMs).toBeGreaterThan(0);
    }
  });

  it("includes prompt text in the payload", () => {
    const result = compileOperation(makeInput({ promptText: "A majestic mountain landscape" }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.promptPayload.prompt).toBe("A majestic mountain landscape");
    }
  });

  it("includes negative prompt when provided", () => {
    const result = compileOperation(
      makeInput({
        promptText: "A scene",
        negativePromptText: "blurry, low quality",
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.promptPayload.negativePrompt).toBe("blurry, low quality");
    }
  });

  it("includes user edits when provided", () => {
    const result = compileOperation(
      makeInput({
        promptText: "Base prompt",
        userEdits: "User override text",
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.promptPayload.userEdits).toBe("User override text");
    }
  });

  it("builds material snapshot from refs", () => {
    const refs = [
      makeMaterialRef({ materialId: "mat_01", contentHash: "hash_a", order: 0 }),
      makeMaterialRef({ materialId: "mat_02", contentHash: "hash_b", order: 1 }),
    ];
    const result = compileOperation(makeInput({ materialRefs: refs }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.materialSnapshot).toHaveLength(2);
      expect(result.value.materialSnapshot[0]!.materialId).toBe("mat_01");
      expect(result.value.materialSnapshot[0]!.contentHash).toBe("hash_a");
    }
  });

  it("preserves distinct positions and hashes for repeated material IDs", () => {
    const refs = [
      makeMaterialRef({ materialId: "mat_01", contentHash: "hash_a", order: 0 }),
      makeMaterialRef({ materialId: "mat_01", contentHash: "hash_b", order: 1 }),
    ];
    const result = compileOperation(makeInput({ materialRefs: refs }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Each provider input position remains reproducible.
      expect(result.value.materialSnapshot).toHaveLength(2);
      expect(result.value.materialSnapshot[0]!.contentHash).toBe("hash_a");
    }
  });

  it("builds model binding snapshot from binding", () => {
    const binding = makeBinding({
      bindingId: "b_01",
      variantId: "v_01",
      endpointId: "cloud://test",
      deploymentVersion: "v1.0.0",
      serviceFamily: "test_family",
      revision: 5,
    });
    const result = compileOperation(makeInput({ binding }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.modelBindingSnapshot.bindingId).toBe("b_01");
      expect(result.value.modelBindingSnapshot.variantId).toBe("v_01");
      expect(result.value.modelBindingSnapshot.revision).toBe(5);
    }
  });

  it("produces a deterministic fingerprint for identical inputs", () => {
    const input = makeInput();
    const result1 = compileOperation(input);
    const result2 = compileOperation(input);
    expect(result1.ok).toBe(true);
    expect(result2.ok).toBe(true);
    if (result1.ok && result2.ok) {
      // Fingerprints should be identical for same inputs
      // (preparedId differs because it's UUID-based, but fingerprint is deterministic)
      expect(result1.value.fingerprint).toBe(result2.value.fingerprint);
      // preparedId is unique per call
      expect(result1.value.preparedId).not.toBe(result2.value.preparedId);
    }
  });

  it("produces different fingerprints when prompt text differs", () => {
    const result1 = compileOperation(makeInput({ promptText: "A sunny day" }));
    const result2 = compileOperation(makeInput({ promptText: "A rainy day" }));
    expect(result1.ok).toBe(true);
    expect(result2.ok).toBe(true);
    if (result1.ok && result2.ok) {
      expect(result1.value.fingerprint).not.toBe(result2.value.fingerprint);
    }
  });

  it("produces different fingerprints when material refs differ", () => {
    const result1 = compileOperation(
      makeInput({ materialRefs: [makeMaterialRef({ materialId: "mat_a", contentHash: "ha" })] }),
    );
    const result2 = compileOperation(
      makeInput({ materialRefs: [makeMaterialRef({ materialId: "mat_b", contentHash: "hb" })] }),
    );
    expect(result1.ok).toBe(true);
    expect(result2.ok).toBe(true);
    if (result1.ok && result2.ok) {
      expect(result1.value.fingerprint).not.toBe(result2.value.fingerprint);
    }
  });

  it("validates the invocation against PreparedInvocationSchema", () => {
    // Missing required fields should be rejected
    const badInput = makeInput({ promptText: "" } as CompileInput);
    // The schema requires fingerprint min(1), so an empty fingerprint would fail
    // but we generate one. Let's test with missing attemptId instead.
    const input = makeInput({ attemptId: "" });
    const result = compileOperation(input);
    // PreparedInvocationSchema requires attemptId min(1) max(128), so empty should fail
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_input");
    }
  });
});

describe("resolveMaterialInputs", () => {
  it("returns empty array for empty input", () => {
    const result = resolveMaterialInputs({ kind: "storyboard", id: "sb_01", revision: 1 }, []);
    expect(result).toEqual([]);
  });

  it("preserves repeated materials in different input positions", () => {
    const refs: MaterialRef[] = [
      makeMaterialRef({ materialId: "a", order: 0 }),
      makeMaterialRef({ materialId: "b", order: 1 }),
      makeMaterialRef({ materialId: "a", order: 2 }),
    ];
    const result = resolveMaterialInputs({ kind: "storyboard", id: "sb_01", revision: 1 }, refs);
    expect(result).toHaveLength(3);
    expect(result[0]!.materialId).toBe("a");
    expect(result[1]!.materialId).toBe("b");
  });

  it("preserves original order of first occurrence", () => {
    const refs: MaterialRef[] = [
      makeMaterialRef({ materialId: "c", order: 2 }),
      makeMaterialRef({ materialId: "a", order: 0 }),
      makeMaterialRef({ materialId: "b", order: 1 }),
    ];
    const result = resolveMaterialInputs({ kind: "storyboard", id: "sb_01", revision: 1 }, refs);
    expect(result).toHaveLength(3);
    expect(result[0]!.materialId).toBe("c");
    expect(result[1]!.materialId).toBe("a");
    expect(result[2]!.materialId).toBe("b");
  });
});

describe("generateFingerprint", () => {
  it("produces a deterministic fingerprint", () => {
    const input = {
      semanticRevisionHash: "hash_01",
      materialSnapshot: [] as PreparedInvocation["materialSnapshot"],
      modelBindingSnapshot: { bindingId: "b_01" },
      promptPayload: { prompt: "test" },
    };
    const fp1 = generateFingerprint(input);
    const fp2 = generateFingerprint(input);
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^fp_/);
  });

  it("changes when semantic revision hash changes", () => {
    const base = {
      semanticRevisionHash: "hash_a",
      materialSnapshot: [] as PreparedInvocation["materialSnapshot"],
      modelBindingSnapshot: { bindingId: "b_01" },
      promptPayload: { prompt: "test" },
    };
    const fpBase = generateFingerprint(base);
    const fpChanged = generateFingerprint({ ...base, semanticRevisionHash: "hash_b" });
    expect(fpBase).not.toBe(fpChanged);
  });

  it("changes when material snapshot changes", () => {
    const base = {
      semanticRevisionHash: "hash_01",
      materialSnapshot: [] as PreparedInvocation["materialSnapshot"],
      modelBindingSnapshot: { bindingId: "b_01" },
      promptPayload: { prompt: "test" },
    };
    const fpEmpty = generateFingerprint(base);
    const fpWithMaterial = generateFingerprint({
      ...base,
      materialSnapshot: [{ materialId: "mat_01", contentHash: "ch_a", order: 0 }],
    });
    expect(fpEmpty).not.toBe(fpWithMaterial);
  });

  it("changes when content locale changes", () => {
    const base = {
      semanticRevisionHash: "hash_01",
      materialSnapshot: [] as PreparedInvocation["materialSnapshot"],
      modelBindingSnapshot: { bindingId: "b_01" },
      promptPayload: { prompt: "test" },
    };
    const fpEn = generateFingerprint({ ...base, contentLocale: "en" });
    const fpZh = generateFingerprint({ ...base, contentLocale: "zh-CN" });
    expect(fpEn).not.toBe(fpZh);
  });

  it("changes when params change", () => {
    const base = {
      semanticRevisionHash: "hash_01",
      materialSnapshot: [] as PreparedInvocation["materialSnapshot"],
      modelBindingSnapshot: { bindingId: "b_01" },
      promptPayload: { prompt: "test" },
    };
    const fpDefault = generateFingerprint(base);
    const fpWithParams = generateFingerprint({ ...base, params: { aspect: "16:9" } });
    expect(fpDefault).not.toBe(fpWithParams);
  });
});
describe("regression: frozen invocation fidelity", () => {
  it("persists parameters, target and capability metadata without sharing mutable input", () => {
    const input = makeInput({ params: { steps: 20, nested: { seed: 9 } } });
    const result = compileOperation(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.params).toEqual(input.params);
    expect(result.value.targetSnapshot).toEqual(input.target);
    expect(result.value.nodeSnapshot).toEqual(input.node);
    expect(Object.isFrozen(result.value.params.nested)).toBe(true);
    input.params!.steps = 30;
    expect(result.value.params.steps).toBe(20);
  });
  it("changes fingerprint when the target revision changes", () => {
    const input = makeInput();
    const first = compileOperation(input);
    const second = compileOperation({
      ...input,
      target: { ...input.target, revision: input.target.revision + 1 },
    });
    expect(first.ok && second.ok && first.value.fingerprint !== second.value.fingerprint).toBe(
      true,
    );
  });
});
