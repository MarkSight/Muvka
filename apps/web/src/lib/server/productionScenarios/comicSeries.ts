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
 * J-03 — comic drama series-aware module (contracts.md §ScenarioProductionModule).
 *
 * Extends J-01 with series/episode awareness. The same comic_drama scenario
 * plan is validated for cross-episode continuity: outfits, props and injuries
 * carry over, approved voice anchors are not re-approved per episode, and the
 * whole season is planned as a batch rather than truncated to one episode.
 *
 * Scene kind "episode" is identified by deliverable.kind === "episode" with an
 * episode number; prevEpisodeAnchorIds are derived from the prior episode's
 * deliverables.
 */

function validationErrors(...errors: PlanValidationIssue[]): PlanValidation {
  return { valid: errors.length === 0, errors, warnings: [] };
}

/** Collect deliverables grouped by episode number, preserving order. Returns a record for type-safe access. */
function episodesFromPlan(plan: CreativePlan): Record<number, typeof plan.deliverables> {
  const episodes: Record<number, typeof plan.deliverables> = {};
  for (const dlv of plan.deliverables) {
    if (dlv.kind === "episode" && dlv.episode !== undefined) {
      const ep = dlv.episode;
      if (!episodes[ep]) episodes[ep] = [];
      episodes[ep].push(dlv);
    }
  }
  return episodes;
}

/** Identity anchors that carry immutable parts across episodes. */
function identityAnchorIds(plan: CreativePlan): string[] {
  return plan.anchors.filter((a) => a.kind === "identity").map((a) => a.id);
}

/** Voice anchors — once approved, they do not need re-approval per episode. */
function voiceAnchorIds(plan: CreativePlan): string[] {
  return plan.anchors.filter((a) => a.kind === "voice").map((a) => a.id);
}

function validateEpisodeStructure(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  if (plan.scenario !== "comic_drama") {
    return validationErrors({
      code: "invalid_input",
      message: "non comic_drama plan; comicSeries module requires comic_drama scenario",
      field: "scenario",
    });
  }

  const episodes = episodesFromPlan(plan);
  const episodeNumbers = Object.keys(episodes)
    .map(Number)
    .sort((a, b) => a - b);

  if (episodeNumbers.length === 0) {
    // A series plan without episode deliverables is valid but may be
    // incomplete — the planRequirements step will note this.
    return validationErrors();
  }

  // Episode numbers must be contiguous starting from 1.
  for (let i = 0; i < episodeNumbers.length; i++) {
    const expected = i + 1;
    if (episodeNumbers[i] !== expected) {
      errors.push({
        code: "invalid_input",
        message: `episode sequence gap: expected episode ${expected}, found ${episodeNumbers[i]}`,
        field: "deliverables",
      });
    }
  }

  // Each episode must have a non-empty requiredShotIds list.
  for (const epNum of episodeNumbers) {
    const dlvs = episodes[epNum];
    if (!dlvs) continue;
    for (const dlv of dlvs) {
      if (dlv.requiredShotIds.length === 0) {
        errors.push({
          code: "invalid_input",
          message: `episode ${epNum} deliverable ${dlv.id} has no shots assigned`,
          field: "deliverables",
        });
      }
    }
  }

  // Cross-episode identity anchors: if episode N carries identity anchors,
  // episode N+1 must reference them or explicitly declare a change.
  const identityIds = new Set(identityAnchorIds(plan));
  if (identityIds.size > 0 && episodeNumbers.length > 1) {
    for (let i = 0; i < episodeNumbers.length - 1; i++) {
      const currentEp = episodeNumbers[i];
      const nextEp = episodeNumbers[i + 1];
      if (currentEp === undefined || nextEp === undefined) continue;
      const currentDlvs = episodes[currentEp];
      const nextDlvs = episodes[nextEp];
      if (!currentDlvs || !nextDlvs) continue;

      const currentShots = new Set(currentDlvs.flatMap((d) => d.requiredShotIds));
      const nextShots = new Set(nextDlvs.flatMap((d) => d.requiredShotIds));

      // Groups referenced by current episode shots carry identity anchors.
      const currentGroups = plan.groups.filter((g) =>
        g.shotIds.some((sid) => currentShots.has(sid)),
      );
      const nextGroups = plan.groups.filter((g) => g.shotIds.some((sid) => nextShots.has(sid)));

      const currentGroupAnchors = new Set(currentGroups.flatMap((g) => g.anchorIds));
      const nextGroupAnchors = new Set(nextGroups.flatMap((g) => g.anchorIds));

      // Identity anchors used in the current episode should carry forward.
      const usedIdentities = [...currentGroupAnchors].filter((id) => identityIds.has(id));
      const carriedIdentities = usedIdentities.filter((id) => nextGroupAnchors.has(id));
      const droppedIdentities = usedIdentities.filter((id) => !nextGroupAnchors.has(id));

      if (droppedIdentities.length > 0) {
        errors.push({
          code: "invalid_input",
          message: `identity anchors [${droppedIdentities.join(", ")}] used in episode ${currentEp} are missing from episode ${nextEp}; outfits, props and injuries may not carry over`,
          field: "deliverables",
        });
      }
    }
  }

  // Voice anchors do not need re-approval per episode.
  const voiceIds = voiceAnchorIds(plan);
  if (voiceIds.length > 0) {
    // They should appear in at least one group's anchorIds to be "used".
    const usedVoiceIds = new Set(plan.groups.flatMap((g) => g.anchorIds));
    const unusedVoices = voiceIds.filter((id) => !usedVoiceIds.has(id));
    if (unusedVoices.length > 0) {
      errors.push({
        code: "invalid_input",
        message: `voice anchors [${unusedVoices.join(", ")}] are not referenced by any generation group; approved voices should be used across episodes`,
        field: "anchors",
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

function validateCrossEpisodeStates(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  const episodes = episodesFromPlan(plan);
  const episodeNumbers = Object.keys(episodes)
    .map(Number)
    .sort((a, b) => a - b);

  if (episodeNumbers.length < 2) return validationErrors();

  // Shots with beforeState/afterState should maintain state continuity:
  // afterState of episode N's last shot should match beforeState of episode N+1's first shot.
  for (let i = 0; i < episodeNumbers.length - 1; i++) {
    const currentEp = episodeNumbers[i];
    const nextEp = episodeNumbers[i + 1];
    if (currentEp === undefined || nextEp === undefined) continue;

    const currentDlvs = episodes[currentEp];
    const nextDlvs = episodes[nextEp];
    if (!currentDlvs || !nextDlvs) continue;

    const currentShotIds = currentDlvs
      .slice()
      .sort((a, b) => a.order - b.order)
      .flatMap((d) => d.requiredShotIds);
    const nextShotIds = nextDlvs
      .slice()
      .sort((a, b) => a.order - b.order)
      .flatMap((d) => d.requiredShotIds);

    const shotsById = new Map(plan.shots.map((shot) => [shot.id, shot]));
    const currentShots = currentShotIds
      .map((shotId) => shotsById.get(shotId))
      .filter((shot): shot is (typeof plan.shots)[number] => Boolean(shot));
    const nextShots = nextShotIds
      .map((shotId) => shotsById.get(shotId))
      .filter((shot): shot is (typeof plan.shots)[number] => Boolean(shot));

    const lastState = currentShots.filter((s) => s.afterState).pop()?.afterState;
    const firstState = nextShots.find((s) => s.beforeState)?.beforeState;

    if (lastState && firstState && lastState !== firstState) {
      errors.push({
        code: "invalid_input",
        message: `state mismatch between episode ${currentEp} (afterState: "${lastState}") and episode ${nextEp} (beforeState: "${firstState}"); continuity may break`,
        field: "shots",
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

function validatePlanNotTruncated(plan: CreativePlan): PlanValidation {
  // User-requested full season must not be truncated to 1 episode.
  // Heuristic: if brief.goal mentions "season", "series", "季" or "系列",
  // expect at least 2 episode deliverables.
  const goal = plan.brief.goal.toLowerCase();
  const seasonPhrases = /season|series|季|系列|全[0-9一二三四五六七八九十]|batch/i;
  if (seasonPhrases.test(goal)) {
    const episodes = episodesFromPlan(plan);
    const epCount = Object.keys(episodes).length;
    // A plan with no episode deliverables can be a valid single-film comic
    // drama.  Only an explicit one-episode truncation violates a season goal.
    if (epCount === 1) {
      return validationErrors({
        code: "invalid_input",
        message: `plan goal "${plan.brief.goal}" indicates a season/series but only ${epCount} episode(s) found; the full season must not be truncated to a single episode`,
        field: "brief.goal",
      });
    }
  }
  return validationErrors();
}

export const comicSeriesModule: ScenarioProductionModule = {
  scenario: "comic_drama",

  validate(plan, _sources) {
    for (const step of [
      validateEpisodeStructure(plan),
      validateCrossEpisodeStates(plan),
      validatePlanNotTruncated(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }

    const episodes = episodesFromPlan(plan);
    const episodeNumbers = Object.keys(episodes)
      .map(Number)
      .sort((a, b) => a - b);
    const identityIds = new Set(identityAnchorIds(plan));
    const voiceIds = new Set(voiceAnchorIds(plan));

    const notes: string[] = [];
    if (episodeNumbers.length === 0) {
      notes.push(
        "no episode deliverables found; plan may be a single-shot or non-series comic drama",
      );
    } else if (episodeNumbers.length === 1) {
      notes.push("single episode only; full season batch expansion not triggered");
    } else {
      notes.push(
        `whole season batch mode: ${episodeNumbers.length} episodes; identity and voice anchors carry across all episodes`,
      );
    }

    const groups = plan.groups.map((group) => {
      const requiredAnchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );

      const hasIdentity = group.anchorIds.some((id) => identityIds.has(id));
      const hasVoice = group.anchorIds.some((id) => voiceIds.has(id));
      const groupNotes: string[] = [];

      if (hasIdentity && !capabilities.imageModelAvailable && !group.sourceMedia) {
        groupNotes.push(
          "identity-carrying group needs image preparation or existing first frame across episodes",
        );
      }
      if (hasVoice) {
        groupNotes.push("voice anchor already approved; no re-approval needed per episode");
      }
      if (group.mode === "reference" && requiredAnchorIds.length === 0) {
        groupNotes.push("reference mode without any anchors; confirm concept-only intent");
      }

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds,
        notes: groupNotes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: identity groups across episodes require existing frames or text-to-video without identity claims",
      );
    }
    if (episodeNumbers.length > 1) {
      capabilityNotes.push(
        `batch mode: ${episodeNumbers.length} episodes processed together; shared identity anchors reduce per-episode setup`,
      );
    }

    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }

    const episodes = episodesFromPlan(plan);
    const episodeNumbers = Object.keys(episodes)
      .map(Number)
      .sort((a, b) => a - b);
    const identityIds = identityAnchorIds(plan);

    // Collect shot ids per episode for episode-granular quality requirements.
    const episodeShotIds = new Map<number, string[]>();
    for (const epNum of episodeNumbers) {
      const dlvs = episodes[epNum];
      if (!dlvs) continue;
      const shotIds = [...new Set(dlvs.flatMap((d) => d.requiredShotIds))];
      episodeShotIds.set(epNum, shotIds);
    }

    const allEpisodeShotIds = [...episodeShotIds.values()].flat();
    const lineIds = plan.story.scenes.flatMap((scene) => scene.lines.map((line) => line.id));
    const dialogueShotIds = plan.shots
      .filter((shot) => shot.lineIds.length > 0)
      .map((shot) => shot.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "series_identity_continuity",
        required: identityIds.length > 0 && episodeNumbers.length > 1,
        description:
          "characters stay visually consistent with their approved identity anchors across all episodes; outfits, props and injuries carry over",
        targetIds: identityIds,
      },
      {
        kind: "fact",
        requirementId: "series_verbatim_dialogue",
        required: lineIds.length > 0,
        description:
          "spoken dialogue matches the planned lines verbatim across all episodes (no dropped or rewritten lines)",
        targetIds: dialogueShotIds,
      },
      {
        kind: "audio",
        requirementId: "series_speaker_alignment",
        required: dialogueShotIds.length > 0,
        description:
          "each line is spoken by its planned speaker with correct timing; approved voice anchors are reused across episodes without re-approval",
        targetIds: dialogueShotIds,
      },
      {
        kind: "timeline",
        requirementId: "series_continuity_states",
        required: episodeNumbers.length > 1,
        description:
          "before/after states (outfit, injuries, props) match across episode boundaries; episode N's afterState leads into episode N+1's beforeState",
        targetIds: allEpisodeShotIds,
      },
      {
        kind: "technical",
        requirementId: "series_dialogue_timing",
        required: dialogueShotIds.length > 0,
        description:
          "dialogue timing respects line delivery speed and shot duration across episodes; no clipped or rushed lines",
        targetIds: dialogueShotIds,
      },
    ];

    // Add episode-granular dialogue timing requirements.
    for (const [epNum, shotIds] of episodeShotIds) {
      const epDialogueShots = shotIds.filter((sid) =>
        plan.shots.some((s) => s.id === sid && s.lineIds.length > 0),
      );
      if (epDialogueShots.length > 0) {
        requirements.push({
          kind: "timeline",
          requirementId: `series_ep${epNum}_dialogue_timing`,
          required: true,
          description: `episode ${epNum} dialogue timing respects delivery speed and shot duration`,
          targetIds: epDialogueShots,
        });
      }
    }

    return productionOk(requirements);
  },
};

function productionErrorLike(message: string): ProductionResult<never> {
  return { ok: false, code: "invalid_input", message, recoverable: true, details: {} };
}
