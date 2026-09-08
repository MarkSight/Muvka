import { randomUUID } from "node:crypto";
import type {
  BudgetView,
  CreativePlan,
  ProductionResult,
  QualityEvidence,
  RepairProposal,
  RepairChangeTarget,
} from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";

/**
 * G-04 — Localized repair proposal generator.
 *
 * Classifies quality defects and produces the smallest meaningful repair
 * proposal. Never proposes full regeneration for CTA text changes — only
 * the overlay layer. Escalates after consecutive same-cause failures.
 */

// ---------------------------------------------------------------------------
// Defect classification
// ---------------------------------------------------------------------------

type DefectClass =
  | "compilation"       // Plan/shot compilation issue
  | "material"          // Material download, reference, or manifest issue
  | "action_split"      // Generation mode / shot splitting issue
  | "edit"              // Edit/extend boundary issue
  | "audio"             // Audio track mismatch or missing
  | "composite"         // Overlay / layer composition issue
  | "regeneration"      // Full regeneration needed
  | "unchanged";        // No defect

interface ClassifiedDefect {
  defectClass: DefectClass;
  affectedShotIds: string[];
  affectedAnchorIds: string[];
  affectedGroupIds: string[];
  affectedDeliverableIds: string[];
  target: RepairChangeTarget;
  field?: string;
  description: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowMs(): number {
  return Date.now();
}

function makeProposalId(): string {
  return `rp_${nowMs()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Categorise a single piece of evidence into a defect class.
 */
function classifyEvidence(
  evidence: QualityEvidence,
  plan: CreativePlan,
): ClassifiedDefect | null {
  const { verdict, kind, reason, referenceHashes } = evidence;

  // Only fail or uncertain verdicts trigger repair proposals
  if (verdict === "pass") return null;

  // --- Technical failures ---
  if (kind === "technical") {
    if (reason.startsWith("media_file_not_found") || reason.startsWith("unexpected_format")) {
      return {
        defectClass: "material",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [plan.groups?.[0]?.id ?? ""].filter(Boolean),
        affectedDeliverableIds: plan.deliverables?.map((d) => d.id) ?? [],
        target: "materials",
        description: reason,
      };
    }

    if (reason.startsWith("duration_too_short")) {
      return {
        defectClass: "regeneration",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "regenerate",
        description: reason,
      };
    }

    if (reason.startsWith("resolution_mismatch")) {
      return {
        defectClass: "compilation",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "prompt",
        field: "parameters.resolution",
        description: reason,
      };
    }

    // Other technical issues
    return {
      defectClass: "regeneration",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "regenerate",
      description: reason || "technical_defect_uncertain",
    };
  }

  // --- Identity drift ---
  if (kind === "identity") {
    if (verdict === "uncertain") {
      return {
        defectClass: "regeneration",
        affectedShotIds: [],
        affectedAnchorIds: referenceHashes,
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "regenerate",
        description: reason || "identity_drift_suspected_requires_confirmation",
      };
    }

    return {
      defectClass: "regeneration",
      affectedShotIds: [],
      affectedAnchorIds: referenceHashes,
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "anchor",
      description: reason || "identity_drift_detected",
    };
  }

  // --- Fact/truth failures ---
  if (kind === "fact") {
    return {
      defectClass: "compilation",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "plan",
      field: "facts",
      description: reason || "fact_verification_failed",
    };
  }

  // --- Audio failures ---
  if (kind === "audio") {
    // CTA text overlays don't need video regeneration
    if (reason.includes("cta") || reason.includes("overlay")) {
      return {
        defectClass: "composite",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "timeline",
        field: "overlays",
        description: reason || "cta_audio_issue",
      };
    }

    // Dialogue track issues
    if (reason.includes("dialogue") || reason.includes("voice")) {
      return {
        defectClass: "audio",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "materials",
        field: "audio_tracks",
        description: reason || "dialogue_audio_issue",
      };
    }

    return {
      defectClass: "audio",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "timeline",
      field: "audio",
      description: reason || "audio_defect",
    };
  }

  // --- Timeline failures ---
  if (kind === "timeline") {
    if (reason.includes("in") || reason.includes("out") || reason.includes("boundary")) {
      return {
        defectClass: "edit",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "timeline",
        field: "in_out",
        description: reason || "edit_boundary_issue",
      };
    }

    return {
      defectClass: "compilation",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "timeline",
      description: reason || "timeline_composition_issue",
    };
  }

  // Default: unknown defect class
  return {
    defectClass: "regeneration",
    affectedShotIds: [],
    affectedAnchorIds: [],
    affectedGroupIds: [],
    affectedDeliverableIds: [],
    target: "regenerate",
    description: reason || "unclassified_defect",
  };
}

/**
 * Check if the defect relates only to CTA text changes.
 * CTA is an overlay layer — fix only the overlay, never the video.
 */
function isCtaOnlyChange(evidence: QualityEvidence, plan: CreativePlan): boolean {
  const reason = evidence.reason.toLowerCase();
  if (reason.includes("cta") || reason.includes("overlay") || reason.includes("subtitle")) {
    // Verify the plan has a CTA field (game_promo or ad_series)
    if (plan.scenario === "game_promo") {
      const story = plan.story as { cta?: { text: string } };
      return Boolean(story?.cta);
    }
    if (plan.scenario === "ad_series") {
      const story = plan.story as { cta?: { text: string } };
      return Boolean(story?.cta);
    }
  }
  return false;
}

/**
 * Determine if this failure is a download-only failure (no regeneration needed).
 */
function isDownloadFailure(evidence: QualityEvidence): boolean {
  const reason = evidence.reason.toLowerCase();
  return (
    reason.includes("download") ||
    reason.includes("network") ||
    reason.includes("timeout") ||
    reason.includes("fetch") ||
    (kindIs("technical", evidence) && reason.includes("unavailable"))
  );
}

function kindIs(expected: string, evidence: QualityEvidence): boolean {
  return evidence.kind === expected;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate a bounded repair proposal from quality evidence.
 *
 * Rules:
 * - CTA text changes => overlay-only fix, zero video regeneration.
 * - Download failures => redownload only.
 * - Identity drift => targeted anchor fix, not blind full regenerate.
 * - Consecutive same-cause failures => escalate (bump attempt).
 * - Uncertain evidence can be re-probed but never converted to pass.
 */
export function proposeRepair(
  evidence: QualityEvidence[],
  plan: CreativePlan,
  budgetView: BudgetView,
  attempt: number = 1,
): ProductionResult<RepairProposal> {
  if (!evidence.length) {
    return productionError("invalid_input", "at_least_one_evidence_required", {
      recoverable: false,
    });
  }

  if (!plan) {
    return productionError("invalid_input", "plan_required", { recoverable: false });
  }

  if (!budgetView) {
    return productionError("invalid_input", "budget_view_required", { recoverable: false });
  }

  if (!Number.isInteger(attempt) || attempt < 1) {
    return productionError("invalid_input", "attempt_must_be_positive_integer", {
      recoverable: false,
    });
  }

  // Check max attempt escalation
  const MAX_ATTEMPTS = 3;
  if (attempt > MAX_ATTEMPTS) {
    return productionError("out_of_range", `repair_attempt_exhausted_max_${MAX_ATTEMPTS}`, {
      recoverable: false,
      details: { attempt, maxAttempts: MAX_ATTEMPTS },
    });
  }

  // Classify all evidence
  const defects: ClassifiedDefect[] = [];
  for (const ev of evidence) {
    const classified = classifyEvidence(ev, plan);
    if (classified) defects.push(classified);
  }

  if (defects.length === 0) {
    return productionError("invalid_input", "no_repairable_defects_found", {
      recoverable: false,
    });
  }

  // Check for CTA-only changes — minimal overlay fix
  const hasCtaOnly = evidence.some((ev) => isCtaOnlyChange(ev, plan));
  if (hasCtaOnly) {
    // Find which deliverable IDs are affected
    const affectedDeliverableIds = plan.deliverables?.map((d) => d.id) ?? [];

    return productionOk({
      proposalId: makeProposalId(),
      reason: "CTA text or overlay-only change — no video regeneration needed",
      evidenceIds: evidence.map((e) => e.evidenceId),
      affected: {
        shotIds: [],
        anchorIds: [],
        groupIds: [],
        deliverableIds: affectedDeliverableIds,
      },
      proposedChanges: [
        {
          target: "timeline",
          field: "overlays",
          description: "Update CTA overlay layer text — zero video provider calls",
        },
      ],
      regeneration: {
        needed: false,
      },
      budget: {
        status: "within_authorization",
        unknownAmount: false,
        estimateMinor: 0,
        currency: budgetView.currency ?? undefined,
      },
      attempt,
    });
  }

  // Check for download-only failures
  const hasDownloadFailure = evidence.some((ev) => isDownloadFailure(ev));
  if (hasDownloadFailure) {
    const downloadEv = evidence.find((ev) => isDownloadFailure(ev));
    return productionOk({
      proposalId: makeProposalId(),
      reason: "Download or network failure — redownload only",
      evidenceIds: evidence.map((e) => e.evidenceId),
      affected: {
        shotIds: [],
        anchorIds: [],
        groupIds: [],
        deliverableIds: [],
      },
      proposedChanges: [
        {
          target: "materials",
          description: downloadEv?.reason ?? "Redownload media from provider",
        },
      ],
      regeneration: {
        needed: false,
        mode: "reference",
        instruction: "Retry download from same source URL",
      },
      budget: {
        status: "within_authorization",
        unknownAmount: false,
        estimateMinor: 0,
        currency: budgetView.currency ?? undefined,
      },
      attempt,
    });
  }

  // Collect affected targets
  const allShotIds = [...new Set(defects.flatMap((d) => d.affectedShotIds))];
  const allAnchorIds = [...new Set(defects.flatMap((d) => d.affectedAnchorIds))];
  const allGroupIds = [...new Set(defects.flatMap((d) => d.affectedGroupIds))];
  const allDeliverableIds = [...new Set(defects.flatMap((d) => d.affectedDeliverableIds))];

  // Determine if regeneration is needed
  const needsRegeneration = defects.some((d) => d.defectClass === "regeneration");
  const needsAnchorFix = defects.some((d) => d.target === "anchor");
  const needsMaterialFix = defects.some((d) => d.defectClass === "material");
  const needsAudioFix = defects.some((d) => d.defectClass === "audio");
  const needsTimelineFix = defects.some((d) => d.defectClass === "edit" || d.defectClass === "composite");

  // Build proposed changes
  const proposedChanges: RepairProposal["proposedChanges"] = [];
  for (const defect of defects) {
    // Skip duplicate targets
    const alreadyHas = proposedChanges.some(
      (pc) => pc.target === defect.target && pc.field === defect.field,
    );
    if (!alreadyHas) {
      proposedChanges.push({
        target: defect.target,
        field: defect.field,
        description: defect.description,
      });
    }
  }

  // Determine regeneration mode
  let regenMode: RepairProposal["regeneration"]["mode"] = undefined;
  let regenInstruction: string | undefined;

  if (needsRegeneration) {
    if (needsAnchorFix) {
      regenMode = "reference";
      regenInstruction = "Regenerate with corrected anchor references to prevent identity drift";
    } else if (allShotIds.length <= 2) {
      regenMode = "edit";
      regenInstruction = "Regenerate affected shots with corrected parameters";
    } else {
      regenMode = "first_last";
      regenInstruction = "Regenerate first and last frames for consistency, then interpolate";
    }
  }

  // Estimate budget impact
  const willRegen = needsRegeneration;
  const isMinor = !willRegen && (needsTimelineFix || needsAudioFix || needsMaterialFix);

  return productionOk({
    proposalId: makeProposalId(),
    reason: defects.map((d) => d.description).join("; "),
    evidenceIds: evidence.map((e) => e.evidenceId),
    affected: {
      shotIds: allShotIds,
      anchorIds: allAnchorIds,
      groupIds: allGroupIds,
      deliverableIds: allDeliverableIds,
    },
    proposedChanges,
    regeneration: {
      needed: willRegen,
      mode: regenMode,
      instruction: regenInstruction,
    },
    budget: {
      status: isMinor ? "within_authorization" : "requires_approval",
      unknownAmount: budgetView.hasUnknownAmount,
      estimateMinor: isMinor ? 0 : undefined,
      currency: budgetView.currency ?? undefined,
    },
    attempt,
  });
}