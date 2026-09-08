import type { DeploymentBinding, OperationKind } from "@markartland/shared/operationNode";
import { describe, expect, it, vi } from "vitest";
import {
  type BindingLookup,
  BindingResolver,
  type ResolveExecutionBindingOptions,
} from "./operationBinding";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function makeLookup(overrides: Partial<BindingLookup> = {}): BindingLookup {
  const noop: BindingLookup = {
    getWorkflowDefault: () => null,
    getProjectBinding: () => null,
    getGlobalDefault: () => null,
    validateBinding: () => ({ ok: true as const, value: true }),
    ...overrides,
  };
  return noop;
}

function makeOptions(
  overrides: Partial<ResolveExecutionBindingOptions> = {},
): ResolveExecutionBindingOptions {
  const base: ResolveExecutionBindingOptions = {
    projectId: "p_01",
    nodeKind: "image.generate",
    operationNodeId: "op_01",
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("BindingResolver", () => {
  describe("resolveExecutionBinding", () => {
    it("returns the explicit binding when provided and valid", () => {
      const explicit = makeBinding({ bindingId: "explicit_01" });
      const resolver = new BindingResolver(makeLookup());
      const result = resolver.resolveExecutionBinding(makeOptions({ explicitBinding: explicit }));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("explicit_01");
      }
    });

    it("fails when explicit binding is invalid", () => {
      const explicit = makeBinding({ bindingId: "bad_binding" });
      const lookup = makeLookup({
        validateBinding: () => ({
          ok: false as const,
          code: "reference_unavailable" as const,
          message: "capability revoked",
          recoverable: false,
          details: {},
        }),
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions({ explicitBinding: explicit }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
        expect(result.message).toContain("explicit binding");
      }
    });

    it("falls back to workflow default when no explicit binding", () => {
      const workflowBinding = makeBinding({ bindingId: "workflow_default" });
      const lookup = makeLookup({
        getWorkflowDefault: () => workflowBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("workflow_default");
      }
    });

    it("fails when workflow default binding is invalid", () => {
      const lookup = makeLookup({
        getWorkflowDefault: () => makeBinding({ bindingId: "stale_wf" }),
        validateBinding: () => ({
          ok: false as const,
          code: "stale_revision" as const,
          message: "deployment version no longer current",
          recoverable: true,
          details: {},
        }),
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
        expect(result.message).toContain("workflow default binding");
      }
    });

    it("falls back to project binding when no explicit or workflow default", () => {
      const projectBinding = makeBinding({ bindingId: "project_default" });
      const lookup = makeLookup({
        getProjectBinding: () => projectBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("project_default");
      }
    });

    it("fails when project binding is invalid", () => {
      const lookup = makeLookup({
        getProjectBinding: () => makeBinding({ bindingId: "bad_project" }),
        validateBinding: () => ({
          ok: false as const,
          code: "reference_unavailable" as const,
          message: "project account not configured",
          recoverable: true,
          details: {},
        }),
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain("project binding");
      }
    });

    it("falls back to global default when no other binding is available", () => {
      const globalBinding = makeBinding({ bindingId: "global_default" });
      const lookup = makeLookup({
        getGlobalDefault: () => globalBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("global_default");
      }
    });

    it("fails when global default binding is invalid", () => {
      const lookup = makeLookup({
        getGlobalDefault: () => makeBinding({ bindingId: "bad_global" }),
        validateBinding: () => ({
          ok: false as const,
          code: "reference_unavailable" as const,
          message: "global capability revoked",
          recoverable: false,
          details: {},
        }),
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain("global default binding");
      }
    });

    it("fails with reference_unavailable when no binding exists at any level", () => {
      const resolver = new BindingResolver(makeLookup());
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
        expect(result.message).toContain("image.generate");
        expect(result.message).toContain("p_01");
      }
    });

    it("respects resolution priority: explicit beats workflow default", () => {
      const explicit = makeBinding({ bindingId: "explicit" });
      const workflowBinding = makeBinding({ bindingId: "workflow" });
      const lookup = makeLookup({
        getWorkflowDefault: () => workflowBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions({ explicitBinding: explicit }));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("explicit");
      }
    });

    it("respects resolution priority: workflow default beats project binding", () => {
      const workflowBinding = makeBinding({ bindingId: "workflow" });
      const projectBinding = makeBinding({ bindingId: "project" });
      const lookup = makeLookup({
        getWorkflowDefault: () => workflowBinding,
        getProjectBinding: () => projectBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("workflow");
      }
    });

    it("respects resolution priority: project binding beats global default", () => {
      const projectBinding = makeBinding({ bindingId: "project" });
      const globalBinding = makeBinding({ bindingId: "global" });
      const lookup = makeLookup({
        getProjectBinding: () => projectBinding,
        getGlobalDefault: () => globalBinding,
      });
      const resolver = new BindingResolver(lookup);
      const result = resolver.resolveExecutionBinding(makeOptions());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.bindingId).toBe("project");
      }
    });
  });

  describe("freezeBindingSnapshot", () => {
    it("returns an immutable frozen copy with preserved revision", () => {
      const binding = makeBinding({ revision: 3 });
      const resolver = new BindingResolver(makeLookup());

      const frozen = resolver.freezeBindingSnapshot(binding);

      // Freezing does not create a new deployment revision
      expect(frozen.revision).toBe(3);

      // Has frozenAtMs timestamp
      expect(frozen.capabilitySnapshot.frozenAtMs).toBeGreaterThan(0);

      // Object is frozen
      expect(Object.isFrozen(frozen)).toBe(true);

      // Original is not mutated
      expect(binding.revision).toBe(3);
    });

    it("passes DeploymentBindingSchema validation", () => {
      const binding = makeBinding();
      const resolver = new BindingResolver(makeLookup());
      expect(() => resolver.freezeBindingSnapshot(binding)).not.toThrow();
    });
  });

  describe("isBindingActive", () => {
    it("returns true when binding.active is true", () => {
      const binding = makeBinding({ active: true });
      const resolver = new BindingResolver(makeLookup());
      expect(resolver.isBindingActive(binding)).toBe(true);
    });

    it("returns false when binding.active is false", () => {
      const binding = makeBinding({ active: false });
      const resolver = new BindingResolver(makeLookup());
      expect(resolver.isBindingActive(binding)).toBe(false);
    });
  });
});
it("regression: freezing preserves deployment identity and isolates nested metadata", () => {
  const binding = makeBinding({ capabilitySnapshot: { limits: { frames: 10 } } });
  const frozen = new BindingResolver(makeLookup()).freezeBindingSnapshot(binding);
  expect(frozen.revision).toBe(binding.revision);
  expect(Object.isFrozen(frozen.capabilitySnapshot.limits)).toBe(true);
  (binding.capabilitySnapshot.limits as { frames: number }).frames = 99;
  expect(frozen.capabilitySnapshot.limits).toEqual({ frames: 10 });
});
it("regression: mode mismatch cannot silently resolve another usage mode", () => {
  const resolver = new BindingResolver(makeLookup());
  const result = resolver.resolveExecutionBinding({
    projectId: "p",
    operationNodeId: "n",
    nodeKind: "video.generate",
    modeId: "image-to-video",
    explicitBinding: makeBinding({ capabilitySnapshot: { modeId: "text-to-video" } }),
  });
  expect(result.ok).toBe(false);
});
