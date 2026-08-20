import type { MarkArtLandDb } from "@markartland/db";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import {
  type DeliveryGateCheckSource,
  type DeliveryGateCheckStatus,
  type DeliveryGateRun,
  type DeliveryGateRunStatus,
  type DeliveryGateResult as PersistedDeliveryGateResult,
  type RecordDeliveryGateResultInput,
  createOrReuseDeliveryGateRun,
  listDeliveryGateResults,
  recordDeliveryGateResult,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { type DeliveryMediaProbeResult, probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  type DeliverySpecEvaluation,
  type DeliverySpecProfile,
  type DeliverySubtitleCue,
  evaluateDeliverySpec,
} from "./deliverySpecPolicy";
import type { FfmpegCommandRunner } from "./ffmpeg";
import type {
  DeliveryGateCheck,
  DeliveryGateCheckId,
  DeliveryGateResult as ExistingDeliveryGateResult,
} from "./workers";

const VISUAL_RULE_SOURCES = {
  anatomy: "delivery_gate_check.anatomy",
  temporal_consistency: "delivery_gate_check.temporal_consistency",
  object_continuity: "delivery_gate_check.object_continuity",
  text_integrity: "delivery_gate_check.text_integrity",
  material_integrity: "delivery_gate_check.material_integrity",
  physics: "delivery_gate_check.physics",
} as const satisfies Record<DeliveryGateCheckId, string>;

export const DELIVERY_VISUAL_CHECK_IDS = Object.freeze(
  Object.keys(VISUAL_RULE_SOURCES) as DeliveryGateCheckId[],
);

export type DeliveryVisualEvidence =
  | {
      availability: "available";
      result: ExistingDeliveryGateResult;
    }
  | {
      availability: "unavailable" | "unknown" | "not_completed";
      reason?: string;
    };

export interface DeliveryManualRequirement {
  checkId: string;
  ruleSource: string;
  reason: string;
}

export interface EvaluateAndRecordDeliveryGateInput {
  candidateKind: string;
  candidateId: string;
  sourceFingerprint: string;
  mediaPath: string;
  profile: DeliverySpecProfile;
  subtitleCues?: readonly DeliverySubtitleCue[] | null;
  visualEvidence?: DeliveryVisualEvidence;
  manualRequirements?: readonly DeliveryManualRequirement[];
  probe?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    runCommand?: FfmpegCommandRunner;
  };
}

export interface DeliveryGateEvaluationResult {
  run: DeliveryGateRun;
  results: PersistedDeliveryGateResult[];
  status: DeliveryGateRunStatus;
  policyVersion: string;
  sourceFingerprint: string;
  reused: boolean;
  probe: DeliveryMediaProbeResult | null;
  spec: DeliverySpecEvaluation | null;
}

interface PlannedCheck extends RecordDeliveryGateResultInput {
  checkSource: DeliveryGateCheckSource;
  status: DeliveryGateCheckStatus;
}

class EvaluationTransactionFailure extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

function requiredText(value: string | undefined, label: string): DomainResult<string> {
  const normalized = value?.trim();
  return normalized
    ? domainSuccess(normalized)
    : domainFailure("invalid_input", `${label} is required`);
}

function validateManualRequirements(
  requirements: readonly DeliveryManualRequirement[],
): DomainResult<DeliveryManualRequirement[]> {
  const normalized: DeliveryManualRequirement[] = [];
  const ids = new Set<string>();
  for (const requirement of requirements) {
    const checkId = requiredText(requirement.checkId, "manualRequirements.checkId");
    if (!checkId.ok) return checkId;
    const ruleSource = requiredText(requirement.ruleSource, "manualRequirements.ruleSource");
    if (!ruleSource.ok) return ruleSource;
    const reason = requiredText(requirement.reason, "manualRequirements.reason");
    if (!reason.ok) return reason;
    if (ids.has(checkId.value)) {
      return domainFailure("invalid_input", "manualRequirements checkId values must be unique");
    }
    ids.add(checkId.value);
    normalized.push({ checkId: checkId.value, ruleSource: ruleSource.value, reason: reason.value });
  }
  return domainSuccess(normalized);
}

function probeCompletenessCheck(probe: DeliveryMediaProbeResult): PlannedCheck {
  return {
    checkSource: "completeness",
    checkId: "media.probe",
    status: probe.status === "available" ? "pass" : "unchecked",
    ruleSource: "deliveryMediaProbe.status",
    expected: { status: "available" },
    actual:
      probe.status === "available"
        ? { status: probe.status, cached: probe.cached }
        : { status: probe.status, error: probe.error.code },
    detail: probe.status === "available" ? undefined : `media_probe_${probe.status}`,
  };
}

function specChecks(evaluation: DeliverySpecEvaluation): PlannedCheck[] {
  return evaluation.checks.map((candidate) => ({
    checkSource: "spec",
    checkId: candidate.id,
    status: candidate.status,
    ruleSource: candidate.ruleSource,
    expected: candidate.expected,
    actual: candidate.actual,
    detail: candidate.detail,
  }));
}

function unavailableVisualCheck(
  id: DeliveryGateCheckId,
  evidence: Exclude<DeliveryVisualEvidence, { availability: "available" }>,
): PlannedCheck {
  return {
    checkSource: "visual",
    checkId: id,
    status: "unchecked",
    ruleSource: VISUAL_RULE_SOURCES[id],
    expected: { status: "pass" },
    actual: { availability: evidence.availability },
    detail: evidence.reason?.trim() || `visual_${evidence.availability}`,
  };
}

function availableVisualCheck(
  id: DeliveryGateCheckId,
  candidates: readonly DeliveryGateCheck[],
): PlannedCheck {
  if (candidates.length !== 1) {
    return {
      checkSource: "visual",
      checkId: id,
      status: "manual",
      ruleSource: VISUAL_RULE_SOURCES[id],
      expected: { exactlyOneNamedResult: true, status: "pass" },
      actual: { resultCount: candidates.length },
      detail: candidates.length === 0 ? "visual_result_missing" : "visual_result_duplicated",
    };
  }
  const candidate = candidates[0];
  if (!candidate) throw new Error("visual_check_index_invariant");
  return {
    checkSource: "visual",
    checkId: id,
    status: candidate.status === "uncertain" ? "manual" : candidate.status,
    ruleSource: VISUAL_RULE_SOURCES[id],
    expected: { status: "pass" },
    actual: {
      status: candidate.status,
      evidenceFrames: candidate.evidenceFrames,
    },
    detail: candidate.status === "uncertain" ? "visual_result_uncertain" : undefined,
  };
}

export function adaptExistingDeliveryVisualChecks(evidence: DeliveryVisualEvidence | undefined): {
  checks: PlannedCheck[];
  manualReason: string | null;
} {
  if (!evidence || evidence.availability !== "available") {
    const unavailable = evidence ?? { availability: "not_completed" as const };
    return {
      checks: DELIVERY_VISUAL_CHECK_IDS.map((id) => unavailableVisualCheck(id, unavailable)),
      manualReason: unavailable.reason?.trim() || `visual_${unavailable.availability}`,
    };
  }

  const checks = DELIVERY_VISUAL_CHECK_IDS.map((id) =>
    availableVisualCheck(
      id,
      evidence.result.checks.filter((candidate) => candidate.id === id),
    ),
  );
  const hasFail = checks.some((candidate) => candidate.status === "fail");
  if (evidence.result.gate === "fail" && !hasFail) {
    checks.push({
      checkSource: "manual",
      checkId: "visual-gate-outcome",
      status: "fail",
      ruleSource: "delivery_gate_check.outcome",
      expected: { gate: "pass" },
      actual: { gate: evidence.result.gate, reason: evidence.result.reason ?? null },
      detail: evidence.result.reason ?? "visual_gate_failed",
    });
  }
  return {
    checks,
    manualReason:
      evidence.result.gate === "manual" || checks.some((candidate) => candidate.status === "manual")
        ? "visual_result_requires_review"
        : null,
  };
}

function manualChecks(
  visualManualReason: string | null,
  requirements: readonly DeliveryManualRequirement[],
): PlannedCheck[] {
  const checks: PlannedCheck[] = requirements.map((requirement) => ({
    checkSource: "manual",
    checkId: requirement.checkId,
    status: "manual",
    ruleSource: requirement.ruleSource,
    expected: { reviewRequired: false },
    actual: { reviewRequired: true, reason: requirement.reason },
    detail: requirement.reason,
  }));
  if (visualManualReason && !requirements.some(({ checkId }) => checkId === "visual-review")) {
    checks.push({
      checkSource: "manual",
      checkId: "visual-review",
      status: "manual",
      ruleSource: "deliveryGateEvaluator.visual",
      expected: { reviewRequired: false },
      actual: { reviewRequired: true, reason: visualManualReason },
      detail: visualManualReason,
    });
  }
  return checks;
}

function aggregateRunStatus(checks: readonly PlannedCheck[]): "pass" | "fail" | "unchecked" {
  if (checks.some((candidate) => candidate.status === "fail")) return "fail";
  if (checks.some((candidate) => candidate.status !== "pass")) return "unchecked";
  return "pass";
}

function reusedResult(
  run: DeliveryGateRun,
  results: PersistedDeliveryGateResult[],
  status: DeliveryGateRunStatus,
  input: EvaluateAndRecordDeliveryGateInput,
): DomainResult<DeliveryGateEvaluationResult> {
  return domainSuccess(
    {
      run,
      results,
      status,
      policyVersion: input.profile.version.trim(),
      sourceFingerprint: input.sourceFingerprint.trim(),
      reused: true,
      probe: null,
      spec: null,
    },
    [],
    { reused: true },
  );
}

/**
 * Orchestrates deterministic probe/spec/visual/manual evidence. This adapter never invokes a
 * vision model: it only consumes the existing six named visual results and persists every check
 * through the delivery gate command owner.
 */
export async function evaluateAndRecordDeliveryGate(
  db: MarkArtLandDb,
  context: OperationContext,
  input: EvaluateAndRecordDeliveryGateInput,
): Promise<DomainResult<DeliveryGateEvaluationResult>> {
  const profileId = requiredText(input.profile.id, "profile.id");
  if (!profileId.ok) return profileId;
  const policyVersion = requiredText(input.profile.version, "profile.version");
  if (!policyVersion.ok) return policyVersion;
  const normalizedManual = validateManualRequirements(input.manualRequirements ?? []);
  if (!normalizedManual.ok) return normalizedManual;

  const applicability = {
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    policyVersion: policyVersion.value,
    sourceFingerprint: input.sourceFingerprint,
  };
  const existing = resolveDeliveryGate(db, context, applicability);
  if (!existing.ok) return existing;
  if (existing.value.applicability === "current" && existing.value.status !== "pending") {
    return reusedResult(existing.value.run, existing.value.results, existing.value.status, input);
  }
  if (
    existing.value.applicability === "stale" &&
    existing.value.run.policyVersion === policyVersion.value &&
    existing.value.run.sourceFingerprint === input.sourceFingerprint.trim()
  ) {
    return reusedResult(existing.value.run, existing.value.results, "stale", input);
  }

  const created = createOrReuseDeliveryGateRun(db, context, applicability);
  if (!created.ok) return created;
  const probe = await probeDeliveryMedia({
    mediaPath: input.mediaPath,
    sourceFingerprint: input.sourceFingerprint,
    ...input.probe,
  });
  const spec = evaluateDeliverySpec({
    profile: { ...input.profile, id: profileId.value, version: policyVersion.value },
    probe,
    subtitleCues: input.subtitleCues,
  });
  const visual = adaptExistingDeliveryVisualChecks(input.visualEvidence);
  const planned = [
    probeCompletenessCheck(probe),
    ...specChecks(spec),
    ...visual.checks,
    ...manualChecks(visual.manualReason, normalizedManual.value),
  ];
  const status = aggregateRunStatus(planned);

  try {
    return db.transaction((tx) => {
      const transactionalDb = tx as unknown as MarkArtLandDb;
      for (const check of planned) {
        const recorded = recordDeliveryGateResult(
          transactionalDb,
          context,
          created.value.id,
          check,
        );
        if (!recorded.ok) throw new EvaluationTransactionFailure(recorded);
      }
      const updated = setDeliveryGateRunStatus(transactionalDb, context, created.value.id, status);
      if (!updated.ok) throw new EvaluationTransactionFailure(updated);
      const results = listDeliveryGateResults(transactionalDb, context, created.value.id);
      if (!results.ok) throw new EvaluationTransactionFailure(results);
      return domainSuccess(
        {
          run: updated.value,
          results: results.value,
          status,
          policyVersion: policyVersion.value,
          sourceFingerprint: input.sourceFingerprint.trim(),
          reused: created.reused === true,
          probe,
          spec,
        },
        [],
        { reused: created.reused },
      );
    });
  } catch (error) {
    if (error instanceof EvaluationTransactionFailure) return error.failure;
    return domainFailure("operation_failed", "Delivery gate evaluation could not be persisted");
  }
}
