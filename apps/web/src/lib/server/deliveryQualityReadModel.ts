import type { MarkArtLandDb } from "@markartland/db";
import {
  type CreativePlan,
  type QualityCheckKind,
  type QualityEvidence,
  type QualityVerdict,
  type ScenarioProductionModule,
  resolveQualityVerdict,
} from "@markartland/shared";
import type { OperationContext } from "./dataObjects/contracts";
import { listDeliveryGateResults, listDeliveryGateRuns } from "./dataObjects/deliveryGateCommands";
import {
  listDeliveryVariantGroups,
  readVariantComparison,
} from "./dataObjects/variantGroupCommands";
import { DELIVERY_PROFILES } from "./deliveryProfiles";
import { getDeliveryTimeline, listDeliveryTimelines } from "./deliveryTimeline";

// ---------------------------------------------------------------------------
// G-03 — Scene quality composition & workflow projection
// ---------------------------------------------------------------------------

export interface QualityGateEntry {
  gateId: string;
  kind: string;
  required: boolean;
  passed: boolean;
  evidence: QualityEvidence[];
}

export interface QualityReadModel {
  gates: QualityGateEntry[];
  overallStatus: "pass" | "fail" | "uncertain";
}

/**
 * Common gates that apply to every scenario regardless of module:
 * - technical: format compatibility, duration reasonableness, audio track presence
 * - identity: character/product visual consistency with approved anchors
 *
 * A gate is required only when the plan has relevant anchors / deliverables.
 */
function buildCommonGates(
  plan: CreativePlan,
  evidence: QualityEvidence[],
): QualityGateEntry[] {
  const byKind = groupByKind(evidence);

  // Technical gate — always required for all deliveries
  const techEvidence = byKind.get("technical") ?? [];
  const technicalGate: QualityGateEntry = {
    gateId: "common_technical",
    kind: "technical",
    required: true,
    evidence: techEvidence,
    passed: resolveQualityVerdict(techEvidence) === "pass",
  };

  // Identity gate — required only when the plan carries identity anchors
  const idEvidence = byKind.get("identity") ?? [];
  const hasIdentityAnchors = plan.anchors.some((a) => a.kind === "identity");
  const identityGate: QualityGateEntry = {
    gateId: "common_identity",
    kind: "identity",
    required: hasIdentityAnchors,
    evidence: idEvidence,
    passed: !hasIdentityAnchors || resolveQualityVerdict(idEvidence) === "pass",
  };

  // Audio gate — required when any deliverable specifies dialogue or narration
  const audioEvidence = byKind.get("audio") ?? [];
  const needsAudio = plan.deliverables.some(
    (d) => d.audio.dialogue || d.audio.narration,
  );
  const audioGate: QualityGateEntry = {
    gateId: "common_audio",
    kind: "audio",
    required: needsAudio,
    evidence: audioEvidence,
    passed: !needsAudio || resolveQualityVerdict(audioEvidence) === "pass",
  };

  return [technicalGate, identityGate, audioGate];
}

/**
 * Scenario-specific gates derived from the module's qualityRequirements.
 * Each requirement becomes one gate entry. Evidence is matched by kind.
 */
function buildScenarioGates(
  module: ScenarioProductionModule,
  plan: CreativePlan,
  evidence: QualityEvidence[],
): QualityGateEntry[] {
  const result = module.qualityRequirements(plan);
  if (!result.ok) return [];

  const byKind = groupByKind(evidence);

  return result.value.map((req) => {
    const gateEvidence = byKind.get(req.kind as QualityCheckKind) ?? [];
    return {
      gateId: req.requirementId,
      kind: req.kind,
      required: req.required,
      evidence: gateEvidence,
      passed:
        !req.required || resolveQualityVerdict(gateEvidence) === "pass",
    };
  });
}

/**
 * Group evidence by its kind for efficient look-up.
 */
function groupByKind(
  evidence: QualityEvidence[],
): Map<QualityCheckKind, QualityEvidence[]> {
  const map = new Map<QualityCheckKind, QualityEvidence[]>();
  for (const e of evidence) {
    const bucket = map.get(e.kind) ?? [];
    bucket.push(e);
    map.set(e.kind, bucket);
  }
  return map;
}

/**
 * Compute the overall status from all gates:
 * - Any required gate with a fail verdict → 'fail'
 * - All required gates pass (or no required gates) → 'pass'
 * - Required gates with only uncertain/missing evidence → 'uncertain'
 */
function computeOverallStatus(gates: QualityGateEntry[]): "pass" | "fail" | "uncertain" {
  const requiredGates = gates.filter((g) => g.required);
  if (requiredGates.length === 0) return "pass";

  let hasUncertain = false;

  for (const gate of requiredGates) {
    if (!gate.passed) {
      const hasFail = gate.evidence.some((e) => e.verdict === "fail");
      if (hasFail) return "fail";
      hasUncertain = true;
    }
  }

  return hasUncertain ? "uncertain" : "pass";
}

/**
 * Build a quality read model from a creative plan, quality evidence, and the
 * plan's scenario production module.
 *
 * Common gates always run first; scenario-specific gates from the module add on
 * top. All required gates must pass for the overall status to be 'pass'.
 *
 * When the module's qualityRequirements returns an error, only common gates
 * are included — the scenario-specific gates are skipped (the caller should
 * handle module resolution errors upstream).
 */
export function buildQualityReadModel(
  plan: CreativePlan,
  evidence: QualityEvidence[],
  module: ScenarioProductionModule,
): QualityReadModel {
  const commonGates = buildCommonGates(plan, evidence);
  const scenarioGates = buildScenarioGates(module, plan, evidence);
  const allGates = [...commonGates, ...scenarioGates];
  return {
    gates: allGates,
    overallStatus: computeOverallStatus(allGates),
  };
}

// ---------------------------------------------------------------------------
// Existing: project-scoped read-only composition for the delivery page
// ---------------------------------------------------------------------------

/**
 * Project-scoped, read-only composition for the delivery page. Lifecycle, gate, and variant
 * records remain owned by their dedicated aggregate query owners; this adapter only shapes them
 * into one HTTP payload and intentionally performs no writes or status promotion.
 */
export function readProjectDeliveryQuality(db: MarkArtLandDb, context: OperationContext) {
  const timelines = listDeliveryTimelines(db, context);
  const gates = listDeliveryGateRuns(db, context);
  const groups = listDeliveryVariantGroups(db, context);
  if (!timelines.ok) return timelines;
  if (!gates.ok) return gates;
  if (!groups.ok) return groups;

  const snapshots = timelines.value.flatMap((timeline) => {
    const snapshot = getDeliveryTimeline(db, context, timeline.id);
    return snapshot.ok
      ? [
          {
            ...snapshot.value.timeline,
            effectiveStatus: snapshot.value.effectiveStatus,
            staleReason: snapshot.value.staleReason,
            items: snapshot.value.items.map((item) => ({
              id: item.id,
              order: item.order,
              scriptEpisodeId: item.scriptEpisodeId,
              videoTrackId: item.videoTrackId,
            })),
          },
        ]
      : [];
  });
  const evidence = gates.value.flatMap((run) => {
    const checks = listDeliveryGateResults(db, context, run.id);
    if (!checks.ok) return [];
    return [
      {
        id: run.id,
        candidateId: run.candidateId,
        status: run.status,
        // A run is current until its lifecycle owner records it stale. We do not synthesize a pass
        // from absent evidence, and legacy JSON is deliberately outside this normalized read path.
        applicability: run.status === "stale" ? "stale" : "current",
        manualDecision: manualDecision(run.manualDecision),
        checks: checks.value.map((check) => ({
          id: check.id,
          source: check.checkSource,
          status: check.status,
          detail: check.detail,
        })),
      },
    ];
  });
  const variants = groups.value.flatMap((group) => {
    const comparison = readVariantComparison(db, context, group.id);
    if (!comparison.ok) return [];
    return [
      {
        ...comparison.value.group,
        members: comparison.value.members.map((member) => ({
          id: member.id,
          candidateId: member.candidateId,
          axisValue: member.axisValue,
          aspectRatio: member.aspectRatio,
          locale: member.locale,
          status: member.status,
          gateStatus: member.gateStatus,
          isBaseline: member.isBaseline,
          isWinner: member.isWinner,
          supersedesMemberId: member.supersedesMemberId,
          tags: member.tags,
          outcome: member.outcome,
        })),
      },
    ];
  });

  return {
    ok: true as const,
    value: {
      timelines: snapshots,
      gates: evidence,
      profiles: Object.values(DELIVERY_PROFILES).map((profile) => ({
        id: profile.id,
        aspectRatio: profile.aspectRatio,
        resolution: profile.resolution,
        safeArea: profile.safeArea,
        mode: "native_generate" as const,
      })),
      variants,
    },
  };
}

function manualDecision(value: Record<string, unknown> | null): {
  reviewer?: string;
  reason?: string;
  decidedAt?: number;
} | null {
  if (!value) return null;
  return {
    reviewer: stringOrUndefined(value.reviewerId),
    reason: stringOrUndefined(value.reason),
    decidedAt: numberOrUndefined(value.decidedAt),
  };
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}