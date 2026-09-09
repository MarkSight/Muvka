import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionRequirements,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";

/**
 * K-03 — game promo variant derivation module (contracts.md §ScenarioProductionModule).
 *
 * Post-main-film variant derivation for game promo plans. A main film must
 * exist before variants can be produced; missing variants mean the production
 * is not complete. Variants inherit the main film's facts and anchors.
 *
 * variant type: "hook" | "portrait" | "landscape" | "language_dub" | "language_subtitle"
 */

export type VariantType = "hook" | "portrait" | "landscape" | "language_dub" | "language_subtitle";

/** Recognised variant type values — derived from deliverable.variant patterns. */
const VARIANT_TYPE_PATTERNS: Record<string, VariantType> = {
  hook_b: "hook",
  hook_a: "hook",
  portrait: "portrait",
  landscape: "landscape",
  dub: "language_dub",
  subtitle: "language_subtitle",
};

function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

/** Determine the variant type from a deliverable spec. */
function classifyVariant(variant: string | undefined): VariantType | null {
  if (!variant) return null;
  const key = variant.toLowerCase().replace(/[_-]/g, "_");
  for (const [pattern, vtype] of Object.entries(VARIANT_TYPE_PATTERNS)) {
    if (key === pattern || key.startsWith(pattern)) return vtype;
  }
  // K-03: numbered hook variants (hook_0, hook_1, …) fall back to the
  // generic hook type; only non-hook names stay unclassified and rejected.
  if (key.startsWith("hook")) return "hook";
  return null;
}

function validateKnownVariantNames(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  for (const deliverable of plan.deliverables) {
    if (deliverable.kind !== "variant" || !deliverable.variant?.trim()) continue;
    if (!classifyVariant(deliverable.variant)) {
      errors.push({
        code: "invalid_input",
        message: `unsupported game promo variant "${deliverable.variant}"; use hook, portrait, landscape, dub, or subtitle`,
        field: `deliverables.${deliverable.id}.variant`,
      });
    }
  }
  return errors.length > 0 ? fail(errors) : { valid: true, errors: [], warnings: [] };
}

/** Collect variants from plan deliverables. */
function collectVariants(plan: CreativePlan): {
  mainDeliverable: boolean;
  variants: Array<{ id: string; type: VariantType; variant: string; deliverableId: string }>;
} {
  const result: {
    mainDeliverable: boolean;
    variants: Array<{ id: string; type: VariantType; variant: string; deliverableId: string }>;
  } = {
    mainDeliverable: false,
    variants: [],
  };

  for (const dlv of plan.deliverables) {
    if (dlv.kind === "main") {
      result.mainDeliverable = true;
    }
    if (dlv.kind === "variant" && dlv.variant) {
      const vtype = classifyVariant(dlv.variant);
      if (vtype) {
        result.variants.push({
          id: `variant_${dlv.id}`,
          type: vtype,
          variant: dlv.variant,
          deliverableId: dlv.id,
        });
      }
    }
  }

  return result;
}

/** Fixture for scene truth — a plan may have variant-like deliverables without
 *  corresponding variant scenes; this function checks scene existence. */
function variantSceneExists(plan: CreativePlan, variantId: string): boolean {
  return plan.story.scenes.some(
    (scene) =>
      scene.id === variantId || (scene as Record<string, unknown>).variantMatch === variantId,
  );
}

function validateMainFilmExists(plan: CreativePlan): PlanValidation {
  if (plan.scenario !== "game_promo") {
    return fail([{ code: "invalid_input", message: "non game_promo plan" }]);
  }

  const info = collectVariants(plan);
  if (!info.mainDeliverable && info.variants.length > 0) {
    return fail([
      {
        code: "reference_unavailable",
        message:
          "variants require a main film deliverable to exist first; no main deliverable found",
        field: "deliverables",
      },
    ]);
  }

  return { valid: true, errors: [], warnings: [] };
}

function validateVariantCompleteness(plan: CreativePlan): PlanValidation {
  if (plan.scenario !== "game_promo") {
    return fail([{ code: "invalid_input", message: "non game_promo plan" }]);
  }

  const errors: PlanValidationIssue[] = [];
  const info = collectVariants(plan);

  // If there are variant deliverables, the plan must have at least one main deliverable.
  if (info.variants.length > 0 && !info.mainDeliverable) {
    errors.push({
      code: "reference_unavailable",
      message: "missing main film: variant deliverables cannot exist without a main film",
      field: "deliverables",
    });
  }

  // Each variant should reference at least one shot.
  for (const variant of info.variants) {
    const dlv = plan.deliverables.find((d) => d.id === variant.deliverableId);
    if (dlv && dlv.requiredShotIds.length === 0) {
      errors.push({
        code: "invalid_input",
        message: `variant "${variant.variant}" (${variant.type}) has no shots assigned; missing variant means production is not complete`,
        field: "deliverables",
      });
    }
  }

  // Language variants must have audio spec with dialogue or subtitles.
  for (const variant of info.variants) {
    if (variant.type === "language_dub" || variant.type === "language_subtitle") {
      const dlv = plan.deliverables.find((d) => d.id === variant.deliverableId);
      if (dlv) {
        if (variant.type === "language_dub" && !dlv.audio.dialogue) {
          errors.push({
            code: "invalid_input",
            message: `language_dub variant "${variant.variant}" must have dialogue audio enabled`,
            field: "deliverables",
          });
        }
        if (variant.type === "language_subtitle" && !dlv.audio.subtitles) {
          errors.push({
            code: "invalid_input",
            message: `language_subtitle variant "${variant.variant}" must have subtitle audio enabled`,
            field: "deliverables",
          });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

export const gamePromoVariantsModule: ScenarioProductionModule = {
  scenario: "game_promo",

  validate(plan, _sources) {
    for (const step of [
      validateKnownVariantNames(plan),
      validateMainFilmExists(plan),
      validateVariantCompleteness(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "game_promo") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non game_promo plan",
        recoverable: true,
        details: {},
      };
    }

    const info = collectVariants(plan);
    const notes: string[] = [];

    if (!info.mainDeliverable) {
      notes.push("no main film deliverable found; variants require a main film");
    }

    if (info.variants.length > 0) {
      notes.push(`${info.variants.length} variant(s) inherit facts and anchors from the main film`);
    }

    // Inherit anchorIds from the main film's groups for variant groups.
    const mainGroupAnchorIds = new Set<string>();
    const mainDeliverable = plan.deliverables.find((d) => d.kind === "main");
    if (mainDeliverable) {
      const mainShotIds = new Set(mainDeliverable.requiredShotIds);
      for (const group of plan.groups) {
        if (group.shotIds.some((sid) => mainShotIds.has(sid))) {
          for (const aid of group.anchorIds) {
            mainGroupAnchorIds.add(aid);
          }
        }
      }
    }

    const groups = plan.groups.map((group) => {
      const requiredAnchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );

      // For variant groups, inherit missing anchors from main film.
      const inheritedAnchors = [...requiredAnchorIds];
      for (const anchorId of mainGroupAnchorIds) {
        if (!inheritedAnchors.includes(anchorId)) {
          inheritedAnchors.push(anchorId);
        }
      }

      const groupNotes: string[] = [];
      const isVariantGroup = plan.deliverables.some(
        (d) => d.kind === "variant" && d.requiredShotIds.some((sid) => group.shotIds.includes(sid)),
      );

      if (isVariantGroup) {
        groupNotes.push("variant group: inherits facts and anchors from main film");
        if (inheritedAnchors.length > requiredAnchorIds.length) {
          groupNotes.push(
            `inherited ${inheritedAnchors.length - requiredAnchorIds.length} anchor(s) from main film`,
          );
        }
      }

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds: inheritedAnchors,
        notes: groupNotes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: variant groups use text-to-video; proof groups compose from capture",
      );
    }
    if (info.variants.length > 0) {
      capabilityNotes.push(
        "variant batch: shared material fingerprints reduce per-variant generation cost",
      );
    }
    if (info.variants.length > 5) {
      capabilityNotes.push(
        `batch size ${info.variants.length} exceeds recommended limit of 5; consider reducing variant count`,
      );
    }

    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "game_promo") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non game_promo plan",
        recoverable: true,
        details: {},
      };
    }

    const info = collectVariants(plan);
    const proofSceneIds = plan.story.scenes
      .filter((scene) => scene.kind === "real_gameplay_proof")
      .map((scene) => scene.id);
    const proofGroupIds = plan.groups
      .filter((group) =>
        plan.shots
          .filter((shot) => group.shotIds.includes(shot.id))
          .some((shot) => proofSceneIds.includes(shot.sceneId)),
      )
      .map((group) => group.id);
    const conceptGroupIds = plan.groups
      .filter((group) =>
        plan.shots
          .filter((shot) => group.shotIds.includes(shot.id))
          .some((shot) => !proofSceneIds.includes(shot.sceneId)),
      )
      .map((group) => group.id);

    const variantDeliverableIds = plan.deliverables
      .filter((d) => d.kind === "variant")
      .map((d) => d.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "fact",
        requirementId: "game_variant_fact_inheritance",
        required: info.variants.length > 0,
        description:
          "all variants inherit facts and anchors from the main film; no variant introduces unsourced claims",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "technical",
        requirementId: "game_variant_ui_legibility",
        required: info.variants.length > 0,
        description:
          "card names, HUD and CTA text in variants are deterministic layers or legible capture, never regenerated",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "fact",
        requirementId: "game_variant_card_text_accuracy",
        required: info.variants.length > 0,
        description:
          "card text and overlay copy in variants match the main film; no variant invents new card names or stats",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "identity",
        requirementId: "game_variant_shared_fingerprint",
        required: info.variants.length > 0,
        description:
          "shared material fingerprints (anchors, facts, scenes) are identical across variants and the main film",
        targetIds: plan.anchors.map((a) => a.id),
      },
      {
        kind: "fact",
        requirementId: "game_proof_is_real_capture",
        required: proofGroupIds.length > 0,
        description:
          "proof segments are real capture: UI, mechanics and outcomes visibly match the game",
        targetIds: proofGroupIds,
      },
      {
        kind: "fact",
        requirementId: "game_concept_labelled",
        required: conceptGroupIds.length > 0,
        description: "concept performance is not presented as gameplay anywhere in frame or copy",
        targetIds: conceptGroupIds,
      },
    ];

    return productionOk(requirements);
  },
};
