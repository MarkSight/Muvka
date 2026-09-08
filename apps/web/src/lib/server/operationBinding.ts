/**
 * OB — unified model binding resolver (D-003, D-015).
 *
 * Extracts the duplicate resolver logic from workers.ts and promptGeneration.ts
 * into a single injectable class. The resolution order is:
 *
 *   child explicit → parent workflow default → project binding → global default
 *
 * Every hit is validated; invalid/withdrawn bindings produce a ProductionResult
 * failure with a reason — never a silent fallback.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-003
 */

import type { ProductionResult } from "@markartland/shared/creativePlan";
import { productionError, productionOk } from "@markartland/shared/creativePlan";
import type { DeploymentBinding, OperationKind } from "@markartland/shared/operationNode";
import { DeploymentBindingSchema } from "@markartland/shared/operationNode";

// ---------------------------------------------------------------------------
// Lookup abstraction — injectable so the resolver stays pure and testable
// ---------------------------------------------------------------------------

/**
 * Data-access interface for resolving bindings from persistence.
 *
 * The BindingResolver depends on this interface rather than a concrete DB
 * implementation, making it unit-testable without a database.
 */
export interface BindingLookup {
  /**
   * Resolve the parent workflow's default binding for the given operation node.
   * Returns null when the node has no parent workflow or the workflow has no
   * default binding set.
   */
  getWorkflowDefault(operationNodeId: string): DeploymentBinding | null;

  /**
   * Get the project-level default binding for a node kind.
   * Returns null when no project binding is configured.
   */
  getProjectBinding(projectId: string, kind: OperationKind): DeploymentBinding | null;

  /**
   * Get the global default binding for a node kind.
   * Returns null when no global default is configured.
   */
  getGlobalDefault(kind: OperationKind): DeploymentBinding | null;

  /**
   * Validate that a binding is still admissible.
   *
   * Checks include: active flag, account enabled, capability not revoked,
   * deployment version still current, health not down. Returns
   * `productionOk(true)` or a `productionError` with a clear reason code
   * such as `"reference_unavailable"` or `"stale_revision"`.
   */
  validateBinding(
    binding: DeploymentBinding,
    context?: ResolveExecutionBindingOptions,
  ): ProductionResult<true>;
}

// ---------------------------------------------------------------------------
// Resolver options
// ---------------------------------------------------------------------------

export interface ResolveExecutionBindingOptions {
  /** Project scope the operation belongs to. */
  projectId: string;
  /** The semantic operation kind being resolved. */
  nodeKind: OperationKind;
  /**
   * The operation node ID, used to look up the parent workflow's default
   * binding via the injectable `BindingLookup`.
   */
  operationNodeId: string;
  /**
   * Optional usage mode that narrows which variant to prefer.
   * When provided, the resolver may filter candidates to those matching
   * the mode.
   */
  modeId?: string;
  /**
   * Child explicit binding — if present and valid, it wins immediately
   * without consulting any other binding source.
   */
  explicitBinding?: DeploymentBinding | null;
}

// ---------------------------------------------------------------------------
// BindingResolver
// ---------------------------------------------------------------------------

/**
 * Unified model binding resolver.
 *
 * Resolves the binding order: child explicit → parent workflow default →
 * project binding → global default. Every candidate is validated before
 * acceptance; an invalid or withdrawn binding returns a failure with a clear
 * reason rather than silently falling back to the next option.
 */
export class BindingResolver {
  constructor(private readonly lookup: BindingLookup) {}

  private validate(
    binding: DeploymentBinding,
    context: ResolveExecutionBindingOptions,
  ): ProductionResult<true> {
    const parsed = DeploymentBindingSchema.safeParse(binding);
    if (!parsed.success || !binding.active)
      return productionError("reference_unavailable", "binding is invalid or inactive");
    if (context.modeId && binding.capabilitySnapshot.modeId !== context.modeId)
      return productionError(
        "reference_unavailable",
        "binding usage mode does not match requested mode",
      );
    return this.lookup.validateBinding(parsed.data, context);
  }

  /**
   * Resolve a deployment binding for the given operation.
   *
   * Resolution order:
   * 1. Child explicit binding (highest priority)
   * 2. Parent workflow default binding
   * 3. Project-level binding for the node kind
   * 4. Global default binding (lowest priority)
   *
   * Returns a `ProductionResult` — either the resolved `DeploymentBinding`
   * or an error describing why resolution failed.
   */
  resolveExecutionBinding(
    options: ResolveExecutionBindingOptions,
  ): ProductionResult<DeploymentBinding> {
    const { projectId, nodeKind, operationNodeId, explicitBinding } = options;

    // 1. Child explicit binding — wins immediately if valid
    if (explicitBinding) {
      const valid = this.validate(explicitBinding, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "explicit binding is invalid or withdrawn",
          {
            details: {
              bindingId: explicitBinding.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
            },
          },
        );
      }
      return productionOk(explicitBinding);
    }

    // 2. Parent workflow default binding
    const workflowDefault = this.lookup.getWorkflowDefault(operationNodeId);
    if (workflowDefault) {
      const valid = this.validate(workflowDefault, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "workflow default binding is invalid or withdrawn",
          {
            details: {
              bindingId: workflowDefault.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
              operationNodeId,
            },
          },
        );
      }
      return productionOk(workflowDefault);
    }

    // 3. Project-level binding
    const projectBinding = this.lookup.getProjectBinding(projectId, nodeKind);
    if (projectBinding) {
      const valid = this.validate(projectBinding, options);
      if (!valid.ok) {
        return productionError("reference_unavailable", "project binding is invalid or withdrawn", {
          details: {
            bindingId: projectBinding.bindingId,
            validationCode: valid.code,
            validationMessage: valid.message,
            nodeKind,
            projectId,
          },
        });
      }
      return productionOk(projectBinding);
    }

    // 4. Global default binding
    const globalDefault = this.lookup.getGlobalDefault(nodeKind);
    if (globalDefault) {
      const valid = this.validate(globalDefault, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "global default binding is invalid or withdrawn",
          {
            details: {
              bindingId: globalDefault.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
            },
          },
        );
      }
      return productionOk(globalDefault);
    }

    // No binding found at any level
    return productionError(
      "reference_unavailable",
      `no binding found for operation kind "${nodeKind}" in project "${projectId}"`,
      {
        details: { nodeKind, projectId },
      },
    );
  }

  /**
   * Create an immutable frozen copy of a binding, preserving its revision
   * and stamping the freeze timestamp into the capability snapshot.
   *
   * The returned binding is parsed through `DeploymentBindingSchema` to
   * ensure structural validity, then `Object.freeze`d to prevent runtime
   * mutation.
   */
  freezeBindingSnapshot(binding: DeploymentBinding): DeploymentBinding {
    const frozen: DeploymentBinding = {
      ...binding,
      revision: binding.revision,
      capabilitySnapshot: {
        ...binding.capabilitySnapshot,
        frozenAtMs: Date.now(),
      },
    };
    return deepFreeze(DeploymentBindingSchema.parse(structuredClone(frozen)));
  }

  /**
   * Check whether a binding is still marked active.
   *
   * Returns `true` when the binding's `active` property is `true`.
   * This is a simple guard — full admission validation should use
   * `BindingLookup.validateBinding()`.
   */
  isBindingActive(binding: DeploymentBinding): boolean {
    return binding.active;
  }
}
/** Freeze an isolated JSON snapshot recursively, including nested provider metadata. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
