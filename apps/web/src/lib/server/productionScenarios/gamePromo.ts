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
 * K-01 — game promo professional module.
 *
 * One film has ONE primary selling point. Real gameplay proof scenes must be
 * backed by trusted captures and are composed, never re-generated; concept
 * scenes may be AI-generated but must never masquerade as gameplay. Unknown
 * dates/links stay unknown — the module refuses to dress them as facts.
 * The world-bible is optional context, never a hard prerequisite.
 */

function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

export const gamePromoModule: ScenarioProductionModule = {
  scenario: "game_promo",
  validate(plan, sources) {
    if (plan.scenario !== "game_promo") {
      return productionOk(fail([{ code: "invalid_input", message: "non game_promo plan" }]));
    }
    const errors: PlanValidationIssue[] = [];
    const trusted = new Set(Object.keys(sources.trustedAssetIds));

    for (const scene of plan.story.scenes) {
      if (scene.kind === "real_gameplay_proof") {
        const proofAssetId = scene.proofAssetId;
        if (!proofAssetId || !trusted.has(proofAssetId)) {
          errors.push({
            code: "reference_unavailable",
            message:
              "real gameplay proof needs trusted capture media; generated footage cannot stand in",
            field: `story.scenes.${scene.id}`,
          });
        }
      }
      if (scene.kind !== "real_gameplay_proof" && scene.proofAssetId) {
        errors.push({
          code: "invalid_input",
          message: "concept scenes must not carry gameplay proof media",
          field: `story.scenes.${scene.id}`,
        });
      }
    }

    // Unknown launch dates/links must stay unknown, never rendered as facts.
    for (const fact of plan.facts) {
      if (fact.status === "unknown") {
        const claimsLaunch = /上线|发售|预约|release|launch|pre-?register/i.test(
          String(fact.value),
        );
        if (claimsLaunch) {
          errors.push({
            code: "invalid_input",
            message: `fact ${fact.id} is unknown and must not back launch claims`,
            field: "facts",
          });
        }
      }
    }
    return productionOk({ valid: errors.length === 0, errors, warnings: [] });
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
    const groups = plan.groups.map((group) => {
      const sceneIds = plan.shots
        .filter((shot) => group.shotIds.includes(shot.id))
        .map((shot) => shot.sceneId);
      const proofScenes = plan.story.scenes.filter(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "real_gameplay_proof",
      );
      const isProof = proofScenes.length > 0;
      const notes: string[] = [];
      if (isProof) {
        notes.push("compose directly from trusted capture; zero generation for this group");
      } else if (group.mode === "text") {
        notes.push("concept performance: AI generation allowed, provenance stays concept");
      }
      return {
        groupId: group.id,
        mode: isProof ? ("text" as const) : group.mode,
        requiresTrustedMedia: isProof,
        requiredAnchorIds: group.anchorIds.filter((anchorId) =>
          plan.anchors.some((anchor) => anchor.id === anchorId),
        ),
        notes,
      };
    });
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : [
          "no image model: concept groups run text-to-video; proof groups still compose from capture",
        ];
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
    const requirements: QualityRequirement[] = [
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
      {
        kind: "technical",
        requirementId: "game_ui_legible",
        required: true,
        description:
          "card names, HUD and CTA text are deterministic layers or legible capture, never regenerated",
        targetIds: plan.deliverables.map((deliverable) => deliverable.id),
      },
      {
        kind: "identity",
        requirementId: "game_character_consistency",
        required: plan.anchors.some((anchor) => anchor.kind === "identity"),
        description: "characters/cards match approved identity anchors across concept shots",
        targetIds: plan.anchors
          .filter((anchor) => anchor.kind === "identity")
          .map((anchor) => anchor.id),
      },
    ];
    return productionOk(requirements);
  },
};
