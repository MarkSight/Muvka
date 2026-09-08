import {
  type CreativePlan,
  type PlanValidation,
  type ProductionRequirements,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";
import { comicDramaModule } from "./productionScenarios/comicDrama.js";
import { comicSeriesModule } from "./productionScenarios/comicSeries.js";
import { gamePromoModule } from "./productionScenarios/gamePromo.js";
import { gamePromoVariantsModule } from "./productionScenarios/gamePromoVariants.js";
import { productPromoModule } from "./productionScenarios/productPromo.js";
import { productPromoChangesModule } from "./productionScenarios/productPromoChanges.js";

/**
 * D-04 — Scenario module registry (contracts.md §ScenarioProductionModule).
 *
 * Maps scenario names to their ScenarioProductionModule implementation.
 * J/K/L own the three modules; this file registers them and makes the
 * mapping available to D (projector) and E (worker wiring).
 *
 * Rules:
 * - Exactly one module per scenario — duplicates are rejected at registration.
 * - Unknown scenarios return `undefined`, never a silent default module.
 * - The registry is a singleton in-process; tests may reset via clearRegistry.
 */

// ---------------------------------------------------------------------------
// Internal mutable registry state
// ---------------------------------------------------------------------------

const registry = new Map<string, ScenarioProductionModule>();

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const REGISTERED_SCENARIOS = new Set<string>();

function mergeValidation(left: PlanValidation, right: PlanValidation): PlanValidation {
  return {
    valid: left.valid && right.valid,
    errors: [...left.errors, ...right.errors],
    warnings: [...left.warnings, ...right.warnings],
  };
}

/** Compose a base scenario contract with its series/variant/change extension.
 * The extension modules intentionally remain independently callable for J/K/L
 * tests, while D's production registry must enforce all applicable rules. */
function composeScenarioModules(
  base: ScenarioProductionModule,
  extension: ScenarioProductionModule,
): ScenarioProductionModule {
  return {
    scenario: base.scenario,
    validate(plan, sources) {
      const baseResult = base.validate(plan, sources);
      const extensionResult = extension.validate(plan, sources);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      return productionOk(mergeValidation(baseResult.value, extensionResult.value));
    },
    planRequirements(plan, capabilities) {
      const baseResult = base.planRequirements(plan, capabilities);
      const extensionResult = extension.planRequirements(plan, capabilities);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      const byGroup = new Map(baseResult.value.groups.map((group) => [group.groupId, group]));
      for (const extensionGroup of extensionResult.value.groups) {
        const current = byGroup.get(extensionGroup.groupId);
        if (!current) {
          byGroup.set(extensionGroup.groupId, extensionGroup);
          continue;
        }
        current.requiresTrustedMedia ||= extensionGroup.requiresTrustedMedia;
        current.requiredAnchorIds = [
          ...new Set([...current.requiredAnchorIds, ...extensionGroup.requiredAnchorIds]),
        ];
        current.notes = [...new Set([...current.notes, ...extensionGroup.notes])];
      }
      return productionOk({
        groups: [...byGroup.values()],
        capabilityNotes: [
          ...new Set([
            ...baseResult.value.capabilityNotes,
            ...extensionResult.value.capabilityNotes,
          ]),
        ],
      });
    },
    qualityRequirements(plan) {
      const baseResult = base.qualityRequirements(plan);
      const extensionResult = extension.qualityRequirements(plan);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      const requirements = new Map<string, QualityRequirement>();
      for (const requirement of [...baseResult.value, ...extensionResult.value]) {
        const current = requirements.get(requirement.requirementId);
        if (!current) {
          requirements.set(requirement.requirementId, requirement);
          continue;
        }
        current.required ||= requirement.required;
        current.targetIds = [...new Set([...current.targetIds, ...requirement.targetIds])];
        current.description = `${current.description}; ${requirement.description}`;
      }
      return productionOk([...requirements.values()]);
    },
  };
}

/**
 * Register a scenario module. Rejects duplicates — a scenario may only have
 * one module. Returns ok(true) on success, or an error result if the scenario
 * is already registered or the module is invalid.
 */
export function registerScenarioModule(module: ScenarioProductionModule): ProductionResult<true> {
  if (!module || !module.scenario) {
    return productionErrorLike("scenario module must have a non-empty scenario name");
  }
  if (REGISTERED_SCENARIOS.has(module.scenario)) {
    return {
      ok: false,
      code: "invalid_input",
      message: `scenario "${module.scenario}" already has a registered module; duplicates are not allowed`,
      recoverable: false,
      details: { scenario: module.scenario },
    };
  }
  registry.set(module.scenario, module);
  REGISTERED_SCENARIOS.add(module.scenario);
  return productionOk(true);
}

/**
 * Get the module for a scenario. Returns undefined for unknown scenarios —
 * never a silent default.
 */
export function getScenarioModule(scenario: string): ScenarioProductionModule | undefined {
  return registry.get(scenario);
}

/**
 * Return all registered modules. Safe for iteration by D projector and E worker.
 */
export function getAllModules(): ScenarioProductionModule[] {
  return [...registry.values()];
}

/**
 * Clear all registered modules. Intended for test isolation only.
 */
export function clearRegistry(): void {
  registry.clear();
  REGISTERED_SCENARIOS.clear();
}

// ---------------------------------------------------------------------------
// Bootstrap: register the complete scenario contracts on import.  Each
// specialised J/K/L module is composed with its base module so registry
// callers cannot accidentally bypass source, media, or continuity checks.
// ---------------------------------------------------------------------------

registerScenarioModule(composeScenarioModules(comicDramaModule, comicSeriesModule));
registerScenarioModule(composeScenarioModules(gamePromoModule, gamePromoVariantsModule));
registerScenarioModule(composeScenarioModules(productPromoModule, productPromoChangesModule));

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

/**
 * Convenience helper to build a `ProductionResult<never>` error with code
 * `invalid_input` and `recoverable: true`. Used by validation steps that
 * return never-shaped errors.
 */
export function productionErrorLike(message: string): ProductionResult<never> {
  return {
    ok: false,
    code: "invalid_input",
    message,
    recoverable: true,
    details: {},
  };
}

// ---------------------------------------------------------------------------
// Convenience: validate a plan against its registered scenario module
// ---------------------------------------------------------------------------

/**
 * Validate a creative plan against the registered module for its scenario.
 * Returns the module's validation result, or an error if no module is
 * registered for the plan's scenario.
 */
export function validatePlanWithRegistry(
  plan: CreativePlan,
  sources: SourceCatalog,
): ProductionResult<PlanValidation> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.validate(plan, sources);
}

/**
 * Get production requirements for a plan using its registered scenario module.
 */
export function planRequirementsWithRegistry(
  plan: CreativePlan,
  capabilities: {
    imageModelAvailable: boolean;
    videoModes: readonly (
      | "text"
      | "first"
      | "last"
      | "first_last"
      | "reference"
      | "edit"
      | "extend"
    )[];
  },
): ProductionResult<ProductionRequirements> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.planRequirements(plan, capabilities);
}

/**
 * Get quality requirements for a plan using its registered scenario module.
 */
export function qualityRequirementsWithRegistry(
  plan: CreativePlan,
): ProductionResult<QualityRequirement[]> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.qualityRequirements(plan);
}
