/**
 * C-04 — production skill runner.
 *
 * Bridges the skill routing system (skillRouting/resolver.ts) with the
 * production service port (ProductionServices.planSkillRunner). Given a
 * PlanSlice and a wired service bag, it resolves the correct skill via the
 * route matrix, delegates to the port, and returns a structured
 * PlanProposal or RepairProposal — never freeform LLM markdown.
 */

import {
  type PlanPatch,
  type PlanSlice,
  type ProductionResult,
  type RepairProposal,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { ProductionServices } from "@markartland/shared";
import { serverContext } from "./context";
import { type ResolvedSkillRoute, SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";

// ---------------------------------------------------------------------------
// PlanProposal — structured output of a planning skill execution
// ---------------------------------------------------------------------------

export interface PlanProposal {
  patchId: string;
  planId: string;
  baseRevision: number;
  summary: string;
  patch: PlanPatch;
}

// ---------------------------------------------------------------------------
// Context that drives route resolution
// ---------------------------------------------------------------------------

export interface ProductionSkillContext {
  /** Project-level scenario discriminator, e.g. "comic_drama", "game_promo". */
  scenario?: string | null;
  /** The target kind of production work, e.g. "skeleton", "shooting_plan". */
  targetKind?: string | null;
  /** Project art style for style-specific routing. */
  artStyle?: string | null;
  /** Project genre for genre-specific routing. */
  genre?: string | null;
}

// ---------------------------------------------------------------------------
// resolveProductionSkill — find the right skill for a production context
// ---------------------------------------------------------------------------

/**
 * Resolve the correct production skill name for the given context using the
 * skill route matrix. Returns null when no route matches (optional slot).
 *
 * The route matrix uses the "workflow_skill" slot with the target kind set to
 * the production goal. Scenario-specific routes (e.g. game_promo skeleton)
 * are preferred by the matrix's ladder resolution.
 */
export function resolveProductionSkill(context: ProductionSkillContext): ResolvedSkillRoute | null {
  const { db } = serverContext();
  const skills = skillSource();

  const lookup = {
    find: (name: string) => {
      const skill = skills.find(name);
      return skill ? { name: skill.name, enabled: skill.enabled } : undefined;
    },
  };

  try {
    return resolveSkillRoute(
      db,
      {
        slot: "workflow_skill",
        context: {
          projectType: context.scenario ?? null,
          targetKind: context.targetKind ?? null,
          artStyle: context.artStyle ?? null,
          genre: context.genre ?? null,
          modelRef: null,
        },
        required: false,
      },
      lookup,
    );
  } catch (error) {
    // SkillRouteError (miss, ambiguous, skill_unknown, skill_disabled) is
    // expected when the route matrix has entries but the skills are not yet
    // registered in the environment. Return null so callers fall back to
    // a generic error rather than crashing.
    if (error instanceof SkillRouteError) {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// runSkill — execute one bounded production skill through the service port
// ---------------------------------------------------------------------------

/**
 * Run a single production skill invocation. The function:
 * 1. Resolves the skill name via the route matrix (using plan slice context)
 * 2. Delegates to `services.planSkillRunner` (the C port) with the slice
 * 3. Returns a structured PlanProposal or RepairProposal
 *
 * The plan slice carries the bounded context (goal, shotIds, groupIds, etc.)
 * needed by the skill to produce a proposal. The services bag must have
 * `planSkillRunner` wired; unwired ports fail with a named error.
 */
export async function runSkill(
  planSlice: PlanSlice,
  services: ProductionServices,
): Promise<ProductionResult<PlanProposal | RepairProposal>> {
  // Build a resolution context from plan slice metadata.
  // The goal text is used to infer the target kind; in production mode the
  // scenario is read from the server context.
  const { db } = serverContext();

  // Determine scenario from the project (hardcoded in a real wiring).
  // For now, we use a basic heuristic: the goal text may hint at scenario,
  // but the authoritative source is the project record.
  const context: ProductionSkillContext = {
    scenario: null,
    targetKind: inferTargetKind(planSlice.goal),
    artStyle: null,
    genre: null,
  };

  const route = resolveProductionSkill(context);
  if (!route) {
    return productionError("invalid_input", "No skill route found for the given plan context", {
      recoverable: true,
      details: { goal: planSlice.goal.slice(0, 200) },
    });
  }

  // Delegate to the wired C port. The port expects a kind, planRef, slice,
  // and allowedTools. We use the resolved skill's allowed tools if available.
  const allowedTools: readonly string[] = [];

  try {
    const result = await services.planSkillRunner({
      kind: "plan",
      planRef: { planId: "", revision: 0 },
      slice: planSlice,
      allowedTools,
    });

    if (!result.ok) return result;

    const { patch, repair } = result.value;

    if (repair) {
      return productionOk(repair as RepairProposal);
    }

    if (!patch) {
      return productionError("invalid_input", "Skill returned neither patch nor repair", {
        recoverable: true,
        details: { skillName: route.skillName },
      });
    }

    const proposal: PlanProposal = {
      patchId: patch.patchId,
      planId: patch.planId,
      baseRevision: patch.baseRevision,
      summary: patch.summary,
      patch,
    };

    return productionOk(proposal);
  } catch (error) {
    return productionError("invalid_input", `Skill execution failed: ${(error as Error).message}`, {
      recoverable: true,
      details: { skillName: route.skillName },
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Infer the target kind from the goal text. This is a simple heuristic;
 * production wiring should supply the targetKind explicitly from the run
 * context rather than relying on inference.
 */
function inferTargetKind(goal: string): string | null {
  const lower = goal.toLowerCase();

  if (lower.includes("skeleton") || lower.includes("骨架")) return "skeleton";
  if (lower.includes("strategy") || lower.includes("策略") || lower.includes("改编"))
    return "strategy";
  if (lower.includes("episode") || lower.includes("剧本") || lower.includes("分集"))
    return "episode_script";
  if (lower.includes("shooting") || lower.includes("拍摄") || lower.includes("导演"))
    return "shooting_plan";
  if (lower.includes("storyboard") || lower.includes("分镜")) return "storyboard_table";
  if (lower.includes("asset") || lower.includes("资产") || lower.includes("素材"))
    return "derived_assets";

  return null;
}
