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
 * L-01 — product promo professional module.
 *
 * A real product needs sufficient trusted appearance media before any frame
 * may claim to show it: a name alone can never back a rendered package.
 * Performance/price/claims must trace to sourced facts; unproven values stay
 * "unknown" and must not enter copy as definite statements. Concept products
 * are allowed but stay explicitly labelled concept. No new product tables —
 * facts live in the plan, media in the asset store.
 */

function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

const OBJECTIVE_CLAIM_PATTERN =
  /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof/i;

export const productPromoModule: ScenarioProductionModule = {
  scenario: "ad_series",
  validate(plan, sources) {
    if (plan.scenario !== "ad_series") {
      return productionOk(fail([{ code: "invalid_input", message: "non ad_series plan" }]));
    }
    const errors: PlanValidationIssue[] = [];
    const warnings: PlanValidationIssue[] = [];
    const trusted = sources.trustedAssetIds;
    // Fact status lives on the plan itself; the catalog only carries
    // asset/novel facts that live outside the plan document.
    const unknownFacts = new Set(
      plan.facts.filter((fact) => fact.status === "unknown").map((fact) => fact.id),
    );

    // A trusted fact proves copy provenance; it never proves that a frame
    // depicts this product.  Appearance trust must bind an identity anchor's
    // asset and body hash to the catalog entry for the same asset.
    const hasTrustedProductAppearance = plan.anchors.some(
      (anchor) =>
        anchor.kind === "identity" &&
        Boolean(anchor.contentHash) &&
        trusted[anchor.assetId] === anchor.contentHash,
    );

    for (const scene of plan.story.scenes) {
      if (scene.kind !== "product_demo") continue;
      const factIds = scene.factIds ?? [];
      // A product demo needs trusted appearance media OR a deliberate
      // concept-mode declaration (all facts unverified + concept note).
      const hasTrustedMedia = hasTrustedProductAppearance;
      const citesOnlyUnknown =
        factIds.length > 0 && factIds.every((factId) => unknownFacts.has(factId));
      if (!hasTrustedMedia && !citesOnlyUnknown) {
        errors.push({
          code: "reference_unavailable",
          message:
            "product demo without trusted appearance media: upload/capture the real product or declare concept mode explicitly",
          field: `story.scenes.${scene.id}`,
        });
      }
    }

    for (const fact of plan.facts) {
      const value = String(fact.value);
      if (OBJECTIVE_CLAIM_PATTERN.test(value) && fact.status === "inferred") {
        errors.push({
          code: "invalid_input",
          message: `objective claim ${fact.id} is system-inferred; it needs a source or must stay unknown`,
          field: "facts",
        });
      }
      if (
        OBJECTIVE_CLAIM_PATTERN.test(value) &&
        fact.status === "provided_unverified" &&
        !fact.source.trim()
      ) {
        warnings.push({
          code: "fact_source_missing",
          message: `objective fact ${fact.id} has no recorded source; it cannot enter copy as verified`,
          field: "facts",
        });
      }
    }

    // Brand constraint wording must exist as a fact or brand constraint —
    // logo/price/QR copy is deterministic-layer material, not model output.
    if (plan.story.brandConstraints.length === 0) {
      warnings.push({
        code: "brand_constraints_missing",
        message:
          "no brand constraints declared: exact logo/brand text handling will fall back to plan facts",
        field: "story.brandConstraints",
      });
    }
    return productionOk({ valid: errors.length === 0, errors, warnings });
  },

  planRequirements(plan, capabilities) {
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
      if (isDemo)
        notes.push(
          "product demo: prefer real-footage motion or controlled compositing over generation",
        );
      if (isBrand)
        notes.push(
          "CTA/brand ending: deterministic overlay layers only, zero video regeneration for text changes",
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
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : ["no image model: package visuals must come from real media or controlled compositing"];
    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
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
        requirementId: "product_geometry_fidelity",
        required: productAnchorIds.length > 0,
        description: "package geometry, structure and colours match the trusted appearance anchor",
        targetIds: productAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "product_claims_sourced",
        required: factSceneIds.length > 0,
        description:
          "performance/price/claim copy traces to sourced facts; unknown values never appear as claims",
        targetIds: factSceneIds,
      },
      {
        kind: "technical",
        requirementId: "product_brand_text_exact",
        required: true,
        description:
          "logo, brand name, price and QR render as deterministic layers with exact approved text",
        targetIds: plan.deliverables.map((deliverable) => deliverable.id),
      },
      {
        kind: "timeline",
        requirementId: "product_scene_continuity",
        required: plan.shots.length > 1,
        description: "lighting/scene changes keep the product packaging invariant across cuts",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];
    return productionOk(requirements);
  },
};
