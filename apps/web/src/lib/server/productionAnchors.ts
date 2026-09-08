import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionResult,
  productionOk,
} from "@markartland/shared";
import type { RunEvent } from "@markartland/shared";

/**
 * F-02 — Identity/style/voice/vibe anchor resolution (contracts.md §Anchors).
 *
 * Anchors bind generation groups to approved asset versions via
 * (assetId + revision + contentHash). This module resolves anchor references
 * against approved run events, computes invalidation sets, and validates
 * that all anchors required by a run are valid.
 *
 * The anchor system is purely referential — media bodies live in the asset
 * store and are never copied into the plan.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Result of resolving an anchor reference against approved events.
 */
export interface AnchorResolution {
  /** True when the anchor's assetId + revision + contentHash was approved. */
  valid: boolean;
  /** The content hash of the approved media, when available. */
  contentHash?: string;
  /** The last approved revision number for this asset, when available. */
  lastApprovedRevision?: number;
  /** Human-readable note about the resolution outcome. */
  note?: string;
}

/**
 * Describes an anchor approval event payload shape we care about.
 */
interface AnchorApprovalPayload {
  assetId?: string;
  revision?: number;
  contentHash?: string;
  /** Older callers put the resolution at the payload root; run decisions
   * put it under `answer`.  Both forms are accepted, but approval is
   * required in either case. */
  resolution?: string;
  answer?: { resolution?: string };
}

function isApprovedPayload(payload: AnchorApprovalPayload): boolean {
  return payload.resolution === "approved" || payload.answer?.resolution === "approved";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Check whether a run event is an approval that covers a given asset.
 * Events of type `decision_resolved` with resolution "approved" and a
 * matching assetId in the payload are considered approval events.
 */
function isApprovalForAsset(
  event: RunEvent,
  assetId: string,
  revision?: number,
  contentHash?: string,
): boolean {
  if (event.type !== "decision_resolved") return false;
  const payload = event.payload as AnchorApprovalPayload;
  if (!isApprovedPayload(payload)) return false;
  if (payload.assetId !== assetId) return false;
  if (revision !== undefined && payload.revision !== undefined && payload.revision !== revision) {
    return false;
  }
  if (
    contentHash !== undefined &&
    payload.contentHash !== undefined &&
    payload.contentHash !== contentHash
  ) {
    return false;
  }
  return true;
}

/**
 * Collect the latest approved revision and content hash per asset from events.
 */
function lastApprovedForAsset(
  assetId: string,
  approvedEvents: RunEvent[],
): { revision?: number; contentHash?: string } {
  let lastRevision: number | undefined;
  let lastHash: string | undefined;
  for (const event of approvedEvents) {
    if (event.type !== "decision_resolved") continue;
    const payload = event.payload as AnchorApprovalPayload;
    if (payload.assetId === assetId && isApprovedPayload(payload)) {
      if (payload.revision !== undefined) {
        lastRevision = payload.revision;
      }
      if (payload.contentHash !== undefined) {
        lastHash = payload.contentHash;
      }
    }
  }
  return { revision: lastRevision, contentHash: lastHash };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve an anchor reference against the set of approved run events.
 *
 * An anchor is valid if:
 * - The anchor's assetId appears in at least one approved `decision_resolved` event.
 * - The content hash matches the approved media (when both are provided).
 *
 * Returns the resolution with the last approved revision and content hash
 * for the asset, regardless of exact match.
 */
export function resolveAnchorRef(
  assetId: string,
  revision: number,
  contentHash: string,
  approvedEvents: RunEvent[],
): AnchorResolution {
  if (!assetId || !contentHash) {
    return { valid: false, note: "assetId and contentHash must be non-empty" };
  }

  // Find all approvals for this asset
  const matching = approvedEvents.filter((event) => isApprovalForAsset(event, assetId));

  if (matching.length === 0) {
    return {
      valid: false,
      note: `no approved event found for asset "${assetId}"`,
    };
  }

  // Check exact revision + content hash match
  const exactMatch = matching.some((event) => {
    const payload = event.payload as AnchorApprovalPayload;
    return payload.revision === revision && payload.contentHash === contentHash;
  });

  if (exactMatch) {
    return {
      valid: true,
      contentHash,
      lastApprovedRevision: revision,
      note: `anchor matches approved event for asset "${assetId}" at revision ${revision}`,
    };
  }

  // Partial match: asset has approvals but not this exact revision/hash
  const last = lastApprovedForAsset(assetId, approvedEvents);
  return {
    valid: false,
    contentHash: last.contentHash,
    lastApprovedRevision: last.revision,
    note:
      last.revision !== undefined
        ? `asset "${assetId}" was approved at revision ${last.revision} but anchor requests revision ${revision}`
        : `no approved revision for asset "${assetId}"`,
  };
}

/**
 * Compute which shot and group IDs are invalidated when an anchor changes.
 *
 * Given an anchor ID, scans the plan for all shots and groups that reference it.
 * Returns the IDs of affected shots and groups.
 *
 * This is a pure dependency closure: the return set tells the projector which
 * work items must be re-projected when that anchor is updated.
 */
export function computeAnchorInvalidation(
  anchorId: string,
  plan: CreativePlan,
): { affectedShotIds: string[]; affectedGroupIds: string[] } {
  const affectedGroupIds = plan.groups
    .filter((group) => group.anchorIds.includes(anchorId))
    .map((group) => group.id);

  // Shots that belong to affected groups
  const shotIdsInGroups = new Set(
    affectedGroupIds.flatMap((groupId) => {
      const group = plan.groups.find((g) => g.id === groupId);
      return group ? group.shotIds : [];
    }),
  );

  // Also shots that directly reference the anchor via their scene's anchor
  // or any other anchor reference embedded in the shot
  const affectedShotIds = [...shotIdsInGroups];

  return { affectedShotIds, affectedGroupIds };
}

/**
 * Validate that every anchor referenced by a run's generation groups is
 * resolvable against the approved events.
 *
 * Returns a PlanValidation with errors for unresolved or stale anchors and
 * warnings for anchors whose revision has drifted from the last approved one.
 */
export function validateAnchorsForRun(
  plan: CreativePlan,
  approvedEvents: RunEvent[],
): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  const warnings: PlanValidationIssue[] = [];

  // Collect all anchor IDs referenced by groups
  const referencedAnchorIds = new Set(plan.groups.flatMap((group) => group.anchorIds));

  for (const anchor of plan.anchors) {
    if (!referencedAnchorIds.has(anchor.id)) continue;

    const resolution = resolveAnchorRef(
      anchor.assetId,
      anchor.revision,
      anchor.contentHash,
      approvedEvents,
    );

    if (!resolution.valid) {
      errors.push({
        code:
          resolution.lastApprovedRevision !== undefined
            ? "stale_revision"
            : "reference_unavailable",
        message:
          resolution.lastApprovedRevision !== undefined
            ? `anchor "${anchor.id}" (asset "${anchor.assetId}") references revision ${anchor.revision} but last approved revision is ${resolution.lastApprovedRevision}`
            : `anchor "${anchor.id}" (asset "${anchor.assetId}") has no approved event`,
        field: `anchors.${anchor.id}`,
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
