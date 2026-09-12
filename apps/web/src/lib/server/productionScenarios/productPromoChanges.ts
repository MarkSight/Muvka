import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";

/**
 * L-03 — product change impact analysis module.
 *
 * A product promo plan that is ALREADY VALIDATED may need a targeted revision
 * after a fact or reference change. This module detects what regenerations a
 * change actually requires — zero more than necessary, never a full rebuild
 * for text-only edits — and enforces the boundary between "needs new footage"
 * and "just update an overlay layer."
 *
 * Key rules:
 * - CTA text change = zero video calls, only overlay layer update.
 * - Packaging/packshot change = all related shots invalidated (geometry,
 *   structure, colours changed — the rendered frame is untrustworthy).
 * - Rotation revealing an invisible back side = new shoot needed, never
 *   generation (AI cannot recreate what was never captured).
 * - Aesthetic approval does not excuse hard facts: a verified claim with a
 *   pretty picture is still a verified claim; unverified facts stay unverified.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

function ok(overrides?: Partial<PlanValidation>): PlanValidation {
  return { valid: true, errors: [], warnings: [], ...overrides };
}

const FACT_CHANGE_PATTERN = /packaging|packshot|外包装|包装|package|bottle|box|label/i;

function shotText(shot: CreativePlan["shots"][number], key: "cameraIntent" | "action"): string {
  const value = (shot as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/** Categories of change a product promo plan may undergo. */
export type ProductChangeKind =
  | "cta_text"
  | "packaging_asset"
  | "packaging_fact"
  | "appearance_fact"
  | "claim_fact"
  | "brand_text"
  | "rotation_reveal";

export interface ProductChangeImpact {
  /** Which change kinds were detected. */
  changeKinds: ProductChangeKind[];
  /** Shot/scene ids that must be regenerated. Empty for CTA/text-only changes. */
  invalidatedShots: string[];
  /** Whether a new real-media capture (shoot) is required, not just regeneration. */
  requiresNewShoot: boolean;
  /** Human-readable summary for user confirmation. */
  summary: string;
}

/**
 * Analyse the impact of a planned patch on a product promo plan.
 * Returns which shots need regeneration and whether a new shoot is needed.
 */
export function analyseProductChangeImpact(
  plan: CreativePlan,
  patchShots: string[],
  changedFactIds: string[],
): ProductionResult<ProductChangeImpact> {
  if (plan.scenario !== "ad_series") {
    return {
      ok: false,
      code: "invalid_input" as const,
      message: "non ad_series plan",
      recoverable: true,
      details: {},
    };
  }

  const changeKinds: ProductChangeKind[] = [];
  const invalidatedShots = new Set<string>();
  let requiresNewShoot = false;

  const ctaScenes = plan.story.scenes.filter((scene) => scene.kind === "cta");
  const productDemoScenes = plan.story.scenes.filter((scene) => scene.kind === "product_demo");

  // Check changed facts for packaging/claim relevance.
  const changedFacts = plan.facts.filter((fact) => changedFactIds.includes(fact.id));

  for (const fact of changedFacts) {
    const valueStr = String(fact.value);
    if (FACT_CHANGE_PATTERN.test(valueStr)) {
      changeKinds.push("packaging_fact");
      // Invalidate all shots in product_demo scenes.
      for (const demo of productDemoScenes) {
        const demoShots = plan.shots
          .filter((shot) => shot.sceneId === demo.id)
          .map((shot) => shot.id);
        for (const shotId of demoShots) invalidatedShots.add(shotId);
      }
    } else {
      changeKinds.push("claim_fact");
    }
  }

  // CTA text-only change: no video regeneration.
  // Detect by checking if the patch only touches CTA scenes.
  const patchCtaShots = patchShots.filter((shotId) => {
    const shot = plan.shots.find((s) => s.id === shotId);
    if (!shot) return false;
    return ctaScenes.some((scene) => scene.id === shot.sceneId);
  });
  const patchNonCtaShots = patchShots.filter((shotId) => !patchCtaShots.includes(shotId));

  if (patchCtaShots.length > 0 && patchNonCtaShots.length === 0 && changedFactIds.length === 0) {
    changeKinds.push("cta_text");
    // CTA-only = zero video regeneration, only overlay layer.
    return productionOk({
      changeKinds,
      invalidatedShots: [],
      requiresNewShoot: false,
      summary: "CTA text change only — zero video regeneration needed, overlay layer update only.",
    });
  }

  // If all changed shots are in CTA scenes and there are no fact changes, it's
  // a brand text / CTA overlay change only.
  if (patchNonCtaShots.length === 0 && changedFactIds.length === 0 && patchShots.length > 0) {
    changeKinds.push("brand_text");
    return productionOk({
      changeKinds,
      invalidatedShots: [],
      requiresNewShoot: false,
      summary:
        "Brand/CTA text change only — no video regeneration needed, overlay layer update only.",
    });
  }

  // Rotations that reveal previously invisible back side: need new shoot.
  // Heuristic: if the patch includes rotation angles > 180 degree change
  // on a product anchor, it's a reveal that needs real capture.
  // This is a simplified detection; in production the patch would carry
  // explicit rotation deltas.
  const productAnchors = plan.anchors.filter((anchor) => anchor.kind === "identity");
  if (productAnchors.length > 0) {
    // Check if any changed shot references a product anchor with rotation
    // that would reveal a previously invisible angle.
    for (const shotId of patchShots) {
      const shot = plan.shots.find((s) => s.id === shotId);
      if (!shot) continue;
      // Rotation reveal detection: this is a heuristic check;
      // in production the patch would carry explicit rotation deltas
      const cameraIntent = shotText(shot, "cameraIntent").toLowerCase();
      const action = shotText(shot, "action").toLowerCase();
      const hasRotationReveal =
        cameraIntent.includes("rotation") ||
        cameraIntent.includes("reveal") ||
        action.includes("背面") ||
        action.includes("back") ||
        action.includes("reveal");
      if (hasRotationReveal) {
        changeKinds.push("rotation_reveal");
        requiresNewShoot = true;
        invalidatedShots.add(shotId);
      }
    }
  }

  // Packaging change on a shot that is NOT a rotation reveal -> regenerable.
  if (changeKinds.includes("packaging_fact")) {
    // All product demo shots are already invalidated above.
    // Non-CTA shots that aren't already invalidated but reference the
    // changed packaging also get invalidated.
    for (const shot of plan.shots) {
      if (invalidatedShots.has(shot.id)) continue;
      const isCta = ctaScenes.some((s) => s.id === shot.sceneId);
      if (isCta) continue;
      if (patchShots.includes(shot.id)) {
        invalidatedShots.add(shot.id);
      }
    }
  }

  // Aesthetic approval doesn't excuse hard facts: if any claim fact changed
  // and the plan's quality gates are bypassed, flag it.
  if (changeKinds.includes("claim_fact")) {
    // Validate that claim facts are still properly sourced.
    for (const fact of changedFacts) {
      if (
        fact.status === "inferred" ||
        (fact.status === "provided_unverified" && !fact.source.trim())
      ) {
        return {
          ok: false,
          code: "reference_unavailable" as const,
          message: `Claim fact "${fact.id}" is unverified or unsourced; aesthetic approval does not excuse fact verification.`,
          recoverable: true,
          details: { factId: fact.id },
        };
      }
    }
  }

  const summary = buildSummary(changeKinds, [...invalidatedShots], requiresNewShoot);
  return productionOk({
    changeKinds,
    invalidatedShots: [...invalidatedShots],
    requiresNewShoot,
    summary,
  });
}

function buildSummary(
  kinds: ProductChangeKind[],
  invalidated: string[],
  needsShoot: boolean,
): string {
  const parts: string[] = [];
  for (const kind of kinds) {
    switch (kind) {
      case "cta_text":
        parts.push("CTA text only (overlay)");
        break;
      case "packaging_asset":
      case "packaging_fact":
        parts.push("packaging change");
        break;
      case "appearance_fact":
        parts.push("product appearance change");
        break;
      case "claim_fact":
        parts.push("claim/performance fact change");
        break;
      case "brand_text":
        parts.push("brand text change (overlay)");
        break;
      case "rotation_reveal":
        parts.push("rotation reveals invisible surface");
        break;
    }
  }
  const changeDesc = parts.join(", ");
  const shotDesc =
    invalidated.length > 0
      ? ` — ${invalidated.length} shot(s) invalidated`
      : " — zero video regeneration";
  const shootDesc = needsShoot ? ", new capture/shoot required (not AI-generable)" : "";
  return `Change: ${changeDesc}.${shotDesc}.${shootDesc}`;
}

// ---------------------------------------------------------------------------
// ScenarioProductionModule implementation
// ---------------------------------------------------------------------------

export const productPromoChangesModule: ScenarioProductionModule = {
  scenario: "ad_series",

  validate(plan: CreativePlan, sources: SourceCatalog): ProductionResult<PlanValidation> {
    if (plan.scenario !== "ad_series") {
      return productionOk(fail([{ code: "invalid_input", message: "non ad_series plan" }]));
    }
    const errors: PlanValidationIssue[] = [];

    // CTA text change = zero video calls, only overlay layer.
    const ctaScenes = plan.story.scenes.filter((scene) => scene.kind === "cta");
    for (const scene of ctaScenes) {
      const ctaShots = plan.shots.filter((shot) => shot.sceneId === scene.id);
      for (const shot of ctaShots) {
        // If a CTA shot has generation mode set, it's a violation:
        // CTA should only be overlay.
        const group = plan.groups.find((g) => g.shotIds.includes(shot.id));
        if (group && group.mode !== "text" && group.mode !== "edit") {
          errors.push({
            code: "invalid_input",
            message: `CTA shot ${shot.id} uses video generation mode ${group.mode}; CTA must be overlay-only`,
            field: `groups.${group.id}.mode`,
          });
        }
      }
    }

    // Packaging change = all related shots invalidated (checked via validate).
    // If a packaging fact changed but some product demo shots still reference
    // the old fact status, flag it.
    for (const scene of plan.story.scenes) {
      if (scene.kind !== "product_demo") continue;
      const demoShots = plan.shots.filter((shot) => shot.sceneId === scene.id);
      for (const shot of demoShots) {
        const shotFactIds = "factIds" in scene ? (scene as { factIds: string[] }).factIds : [];
        for (const factId of shotFactIds) {
          const fact = plan.facts.find((f) => f.id === factId);
          if (!fact) continue;
          // If a packaging fact is unverified but the shot references it as
          // verified visual, that's an error.
          if (FACT_CHANGE_PATTERN.test(String(fact.value)) && fact.status !== "verified") {
            errors.push({
              code: "reference_unavailable",
              message: `Packaging fact "${factId}" is ${fact.status} but shot ${shot.id} references it as visual; all related shots must be invalidated`,
              field: `story.scenes.${scene.id}.shot.${shot.id}`,
            });
          }
        }
      }
    }

    // Aesthetic approval doesn't excuse hard facts.
    for (const fact of plan.facts) {
      const value = String(fact.value);
      const isObjectiveClaim =
        /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof/i.test(value);
      if (isObjectiveClaim && fact.status === "inferred") {
        errors.push({
          code: "reference_unavailable",
          message: `Objective claim "${fact.id}" is system-inferred; aesthetic approval does not replace fact verification`,
          field: "facts",
        });
      }
    }

    // Rotation reveals invisible back = need new shoot, not generation.
    for (const shot of plan.shots) {
      const cameraIntent = shotText(shot, "cameraIntent").toLowerCase();
      const action = shotText(shot, "action").toLowerCase();
      const revealsBack =
        cameraIntent.includes("rotation") &&
        (action.includes("背面") || action.includes("reveal") || action.includes("back"));
      if (revealsBack) {
        errors.push({
          code: "reference_unavailable",
          message: `Shot ${shot.id} reveals back/invisible surface of product; this requires a real capture, not AI generation`,
          field: `story.shots.${shot.id}`,
        });
      }
    }

    return productionOk({
      valid: errors.length === 0,
      errors,
      warnings: [],
    });
  },

  planRequirements(
    plan: CreativePlan,
    capabilities: { imageModelAvailable: boolean; videoModes: readonly string[] },
  ): ProductionResult<{
    groups: Array<{
      groupId: string;
      mode:
        | "text"
        | "first"
        | "last"
        | "first_last"
        | "reference"
        | "edit"
        | "extend"
        | "fl2va"
        | "ref2va";
      requiresTrustedMedia: boolean;
      requiredAnchorIds: string[];
      notes: string[];
    }>;
    capabilityNotes: string[];
  }> {
    if (plan.scenario !== "ad_series") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non ad_series plan",
        recoverable: true,
        details: {},
      };
    }

    const groups = plan.groups.map((group) => {
      const sceneIds = plan.shots
        .filter((shot) => group.shotIds.includes(shot.id))
        .map((shot) => shot.sceneId);
      const isDemo = plan.story.scenes.some(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "product_demo",
      );
      const isBrand = plan.story.scenes.some(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "cta",
      );
      const notes: string[] = [];

      if (isDemo) {
        // Prefer real footage motion or controlled compositing for quality gaps.
        notes.push(
          "quality gap recovery: prefer real-footage motion or controlled compositing over unbounded re-generation",
        );
      }

      if (isBrand) {
        notes.push("CTA/brand: overlay layer only, zero video regeneration for text changes");
      }

      // No unbounded re-generation cards: if a group has quality issues,
      // the repair plan must be bounded.
      notes.push(
        "no unbounded re-generation: each quality gap has exactly one bounded repair attempt",
      );

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: isDemo,
        requiredAnchorIds: group.anchorIds.filter((anchorId) =>
          plan.anchors.some((anchor) => anchor.id === anchorId),
        ),
        notes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: packaging visuals must come from real media or controlled compositing",
      );
    }

    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan: CreativePlan): ProductionResult<QualityRequirement[]> {
    if (plan.scenario !== "ad_series") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non ad_series plan",
        recoverable: true,
        details: {},
      };
    }

    const productAnchorIds = plan.anchors
      .filter((anchor) => anchor.kind === "identity")
      .map((anchor) => anchor.id);

    const factSceneIds = plan.story.scenes
      .filter((scene) => (scene.factIds ?? []).length > 0)
      .map((scene) => scene.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "change_geometry_fidelity",
        required: productAnchorIds.length > 0,
        description:
          "packaging geometry, structure and colours match the trusted appearance anchor after change",
        targetIds: productAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "change_fact_sourcing",
        required: factSceneIds.length > 0,
        description:
          "performance/price/claim copy traces to sourced facts after revision; unknown values never appear as claims",
        targetIds: factSceneIds,
      },
      {
        kind: "technical",
        requirementId: "change_brand_text_exact",
        required: true,
        description:
          "logo, brand name, price and QR render as deterministic layers with exact approved text after change",
        targetIds: plan.deliverables.map((d) => d.id),
      },
      {
        kind: "timeline",
        requirementId: "change_scene_continuity",
        required: plan.shots.length > 1,
        description:
          "lighting/scene changes keep the product packaging invariant across cuts after revision",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];

    return productionOk(requirements);
  },
};
