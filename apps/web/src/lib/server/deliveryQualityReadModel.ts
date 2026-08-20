import type { MarkArtLandDb } from "@markartland/db";
import type { OperationContext } from "./dataObjects/contracts";
import { listDeliveryGateResults, listDeliveryGateRuns } from "./dataObjects/deliveryGateCommands";
import {
  listDeliveryVariantGroups,
  readVariantComparison,
} from "./dataObjects/variantGroupCommands";
import { DELIVERY_PROFILES } from "./deliveryProfiles";
import { getDeliveryTimeline, listDeliveryTimelines } from "./deliveryTimeline";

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
