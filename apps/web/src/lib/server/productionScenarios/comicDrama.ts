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
 * J-01 — comic drama professional module (contracts.md §ScenarioProductionModule).
 *
 * Original ("idea") plans go straight to story/character/scene structure with
 * no novel prerequisite; novel adaptations keep their sourceRef and must not
 * invent quotations that the source does not carry. Creative settings are
 * facts with status creative_setting — clearly distinct from objective,
 * sourced facts. The module never starts runs and never touches storage.
 */

function validationErrors(...errors: PlanValidationIssue[]): PlanValidation {
  return { valid: errors.length === 0, errors, warnings: [] };
}

function validateSources(plan: CreativePlan, sources: SourceCatalog): PlanValidation {
  const source = plan.brief.source;
  if (source.kind === "idea") {
    // Original creation: no novel object is required and none may be implied.
    return validationErrors();
  }
  if (!sources.novelIds.includes(source.novelId)) {
    return validationErrors({
      code: "reference_unavailable",
      message: `adaptation source novel ${source.novelId} is not present in the project`,
      field: "brief.source.novelId",
    });
  }
  return validationErrors();
}

function validateStory(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  if (plan.scenario !== "comic_drama") {
    return validationErrors({ code: "invalid_input", message: "non comic_drama plan" });
  }
  if (plan.story.scenes.length === 0) {
    errors.push({
      code: "invalid_input",
      message: "comic drama needs at least one scene",
      field: "story.scenes",
    });
  }
  const lineIds = new Set<string>();
  for (const scene of plan.story.scenes) {
    if (scene.summary.trim().length === 0) {
      errors.push({
        code: "invalid_input",
        message: `scene ${scene.id} has no summary`,
        field: "story.scenes",
      });
    }
    for (const line of scene.lines) {
      if (lineIds.has(line.id)) {
        errors.push({
          code: "invalid_input",
          message: `duplicate line id ${line.id}`,
          field: "story.scenes",
        });
      }
      lineIds.add(line.id);
      if (line.text.trim().length === 0) {
        errors.push({
          code: "invalid_input",
          message: `line ${line.id} is empty`,
          field: "story.scenes",
        });
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings: [] };
}

function validateDialogueSources(plan: CreativePlan): PlanValidation {
  // Adaptation integrity: a novel-sourced plan may only cite lines that exist
  // in the plan as its own structured dialogue; it never fabricates "original
  // text" quotations. Facts carrying a novel citation must have a source.
  const errors: PlanValidationIssue[] = [];
  if (plan.brief.source.kind !== "idea") {
    for (const fact of plan.facts) {
      if (fact.status === "verified" && !fact.source.trim()) {
        errors.push({
          code: "invalid_input",
          message: `verified fact ${fact.id} cites no source; adaptations cannot invent provenance`,
          field: "facts",
        });
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings: [] };
}

export const comicDramaModule: ScenarioProductionModule = {
  scenario: "comic_drama",
  validate(plan, sources) {
    for (const step of [
      validateSources(plan, sources),
      validateStory(plan),
      validateDialogueSources(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }
    const groups = plan.groups.map((group) => {
      const anchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );
      const identityAnchors = plan.anchors.filter(
        (anchor) => anchor.kind === "identity" && group.anchorIds.includes(anchor.id),
      );
      const needsIdentity = identityAnchors.length > 0 && group.mode !== "text";
      const notes: string[] = [];
      if (needsIdentity && !capabilities.imageModelAvailable && !group.sourceMedia) {
        notes.push("identity-carrying group needs image preparation or an existing first frame");
      }
      if (group.mode === "reference" && identityAnchors.length === 0) {
        notes.push("reference mode without identity anchors: confirm the concept-only intent");
      }
      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds: anchorIds,
        notes,
      };
    });
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : [
          "no image model: identity groups require existing frames or text-to-video without identity claims",
        ];
    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }
    const identityAnchorIds = plan.anchors
      .filter((anchor) => anchor.kind === "identity")
      .map((a) => a.id);
    const lineIds = plan.story.scenes.flatMap((scene) => scene.lines.map((line) => line.id));
    const dialogueShotIds = plan.shots
      .filter((shot) => shot.lineIds.length > 0)
      .map((shot) => shot.id);
    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "comic_identity_consistency",
        required: identityAnchorIds.length > 0,
        description: "characters stay visually consistent with their approved identity anchors",
        targetIds: identityAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "comic_verbatim_dialogue",
        required: lineIds.length > 0,
        description:
          "spoken dialogue matches the planned lines verbatim (no dropped or rewritten lines)",
        targetIds: dialogueShotIds,
      },
      {
        kind: "audio",
        requirementId: "comic_speaker_alignment",
        required: dialogueShotIds.length > 0,
        description:
          "each line is spoken by its planned speaker with correct timing inside the shot",
        targetIds: dialogueShotIds,
      },
      {
        kind: "timeline",
        requirementId: "comic_continuity_states",
        required: plan.shots.some((shot) => shot.beforeState || shot.afterState),
        description: "before/after states (outfit, injuries, props) match the plan across shots",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];
    return productionOk(requirements);
  },
};

function productionErrorLike(message: string): ProductionResult<never> {
  return { ok: false, code: "invalid_input", message, recoverable: true, details: {} };
}
