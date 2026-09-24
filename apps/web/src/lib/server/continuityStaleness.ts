import { createHash } from "node:crypto";
import { type MarkArtLandDb, mediaCandidates, videoCandidates, videoTracks } from "@markartland/db";
import {
  GENERATION_SNAPSHOT_KEYS,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialModality,
  type MaterialSemanticRole,
  canonicalJsonStringify,
} from "@markartland/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import {
  type ContinuityReferenceFact,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { verifyFrozenVideoSnapshot } from "./videoRemoteRecovery";

/**
 * Continuity staleness read model (D-015, T-E05-F04-031).
 *
 * Answers one question for a frozen generation request: does the snapshot that
 * was actually sent still describe the visual facts its target resolves to
 * today? The comparison is by content hash, mode and profile/workflow identity
 * only — never by `updatedAt`, prompt text or `visualSpec` text (D-013, D-015).
 *
 * The model is pure and read-only: it never queues work, never deletes media,
 * never rewrites a frozen snapshot and never calls a provider or vision model.
 * It recomputes the current effective materials through the existing continuity
 * resolver (T019) and compares them against the candidate's frozen
 * `GenerationSnapshot` references using the recovery verification conventions
 * (T027 / `verifyFrozenVideoSnapshot`).
 *
 * Status semantics:
 * - `fresh`: every compared fact is identical (an `updatedAt` bump, a prompt
 *   rewrite, an alias rename or a `visualSpec` prose change is deliberately not
 *   staleness).
 * - `stale`: at least one compared reference changed, disappeared, was added as
 *   required, or the request identity (mode/profile/workflow) changed.
 * - `unverifiable`: nothing trustworthy to compare — no snapshot (legacy row),
 *   an unparseable or hash-inconsistent snapshot, a missing target, or a target
 *   kind this read model has no closure for. Never reported as `fresh`.
 */

/** Candidate states that mean "the frozen request is still in flight". */
const IN_FLIGHT_MEDIA_STATES = new Set(["queued", "generating", "running"]);
const IN_FLIGHT_VIDEO_STATES = new Set([
  "queued",
  "generating",
  "submitting",
  "remote_pending",
  "abandoned_pending",
  "submission_unknown",
]);
const IN_FLIGHT_TRACK_STATES = new Set([
  "queued",
  "generating",
  "submitting",
  "remote_pending",
  "submission_unknown",
]);

const COMPARISON_CACHE_LIMIT = 64;
const UNAVAILABLE_HASH_PLACEHOLDER = "<unavailable>";

export type ContinuityStalenessStatus = "fresh" | "stale" | "unverifiable";

export type ContinuityStalenessReasonCode =
  | "material_changed"
  | "material_added"
  | "material_removed"
  | "current_hash_unavailable"
  | "mode_changed"
  | "profile_changed"
  | "workflow_changed"
  | "no_snapshot"
  | "snapshot_unverifiable"
  | "target_not_found"
  | "closure_unavailable";

/**
 * A node in the visual fact chain. `candidate` is the compared row itself when
 * it cannot be attributed to a graph node; `image_flow` only ever appears as a
 * compared target (this read model never proposes it for regeneration).
 */
export interface ContinuityStalenessNode {
  kind: "asset" | "derived_asset" | "storyboard" | "video_track" | "image_flow" | "candidate";
  id: string;
}

/**
 * The most upstream node(s) whose regeneration resolves the staleness. When a
 * body changed, that is the node owning the changed body (e.g. the asset
 * candidate whose image changed, not the storyboard that consumes it); when
 * only the request identity changed, or nothing is attributable, it is the
 * compared target itself.
 */
export interface ContinuityStalenessFrontierNode extends ContinuityStalenessNode {
  reason: "material_source" | "target";
  materialIds: string[];
  reasons: ContinuityStalenessReasonCode[];
}

export interface ContinuityStalenessDelta {
  kind: "changed" | "removed" | "added";
  semanticRole: MaterialSemanticRole;
  /** Frozen material id (null for `added`). */
  snapshotMaterialId: string | null;
  /** Current material id (null for `removed`). */
  currentMaterialId: string | null;
  /** Body the frozen request actually sent (null for `added`). */
  snapshotContentHash: string | null;
  /** Body the current closure resolves to (null when it has no readable hash). */
  currentContentHash: string | null;
  /** Node owning the current material, when the change is attributable. */
  source: ContinuityStalenessNode | null;
  /** Required flag of the current material; removed entries were sent by the freeze. */
  required: boolean;
}

export interface ContinuityStalenessComparison {
  status: ContinuityStalenessStatus;
  reasons: ContinuityStalenessReasonCode[];
  /** The node this comparison answers for. */
  target: ContinuityStalenessNode;
  /** True while the frozen request is still in flight (must not be rewritten). */
  frozen: boolean;
  snapshotId: string | null;
  snapshotCanonicalHash: string | null;
  snapshotIntegrity: "verified" | "legacy_unverifiable" | "snapshot_unverifiable";
  /** null when the candidate carries no stored input fingerprint (legacy row). */
  inputFingerprintMatches: boolean | null;
  /** Fingerprint of the frozen side: ordered reference hashes + mode + profile/workflow. */
  comparisonFingerprint: string | null;
  /** Same projection over the current closure and the supplied request identity. */
  currentComparisonFingerprint: string | null;
  /** False when the caller supplied no current request identity to compare. */
  requestIdentityCompared: boolean;
  /** Frozen material ids whose body no longer matches its current counterpart. */
  changedMaterialIds: string[];
  /** Frozen material ids with no counterpart in the current closure. */
  removedMaterialIds: string[];
  /** Current material ids that were not part of the frozen request. */
  addedMaterialIds: string[];
  deltas: ContinuityStalenessDelta[];
  regenerationFrontier: ContinuityStalenessFrontierNode[];
  /** Ordered content hashes the frozen request sent. */
  comparedReferenceHashes: string[];
  /** Ordered content hashes of the current closure. */
  currentReferenceHashes: string[];
  /** Current material ids that carry no readable content hash. */
  unverifiableMaterialIds: string[];
}

/** One material of the target's current effective closure. */
export interface ContinuityCurrentMaterial {
  materialId: string;
  contentHash: string | null;
  modality: MaterialModality;
  semanticRole: MaterialSemanticRole;
  order: number;
  required: boolean;
  source: ContinuityStalenessNode | null;
}

export interface ContinuityRequestIdentity {
  mode?: string;
  profileId?: string;
  profileVersion?: number;
  workflowHash?: string | null;
}

export interface CompareContinuitySnapshotInput {
  snapshot: GenerationSnapshot;
  currentMaterials: readonly ContinuityCurrentMaterial[];
  target: ContinuityStalenessNode;
  frozen?: boolean;
  currentRequestIdentity?: ContinuityRequestIdentity;
}

export type ContinuityStalenessTarget =
  | { kind: "media_candidate"; candidateId: string }
  | { kind: "video_candidate"; candidateId: string }
  | { kind: "storyboard"; storyboardId: string; candidateId?: string }
  | { kind: "video_track"; videoTrackId: string; candidateId?: string };

export interface ResolveContinuityStalenessInput {
  projectId: string;
  target: ContinuityStalenessTarget;
  /**
   * The effective request identity the target would use today (mode/profile/
   * workflow from the worker's provider resolution). Absent means the identity
   * dimension is reported as not compared rather than assumed unchanged.
   */
  currentRequestIdentity?: ContinuityRequestIdentity;
}

export interface ContinuityMaterialIdentity {
  sourceKind: string;
  sourceId: string;
  revision: number;
  contentHash: string | null;
  semanticRole: MaterialSemanticRole;
}

/**
 * Stable material id derivation. This mirrors the compiler's private
 * `stableId("mat", …)` projection exactly (`continuityMaterialCompiler.ts`), so
 * current-side ids are directly comparable with the ids frozen inside a
 * snapshot. A shared exported helper in the compiler module would remove this
 * copy — see the task report.
 */
export function continuityMaterialId(identity: ContinuityMaterialIdentity): string {
  return `mat_${createHash("sha256")
    .update(canonicalJsonStringify(identity), "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

export interface ContinuityComparisonIdentity {
  mode: string;
  profileId: string;
  profileVersion: number;
  workflowHash: string | null;
  referenceHashes: readonly string[];
}

/**
 * The compared fingerprint: ordered reference body hashes plus mode and
 * profile/workflow identity. Prompt text, durations and UI-only fields are
 * deliberately outside it (D-013).
 */
export function continuityComparisonFingerprint(identity: ContinuityComparisonIdentity): string {
  return createHash("sha256")
    .update(
      canonicalJsonStringify({
        mode: identity.mode,
        profileId: identity.profileId,
        profileVersion: identity.profileVersion,
        workflowHash: identity.workflowHash,
        referenceHashes: [...identity.referenceHashes],
      }),
      "utf8",
    )
    .digest("hex");
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function orderedReferenceHashes(
  references: readonly { contentHash: string | null; order: number; materialId: string }[],
): string[] {
  return [...references]
    .sort(
      (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
    )
    .map((reference) => reference.contentHash ?? UNAVAILABLE_HASH_PLACEHOLDER);
}

function unverifiableComparison(
  reason: ContinuityStalenessReasonCode,
  target: ContinuityStalenessNode,
  frozen: boolean,
  integrity: ContinuityStalenessComparison["snapshotIntegrity"],
  snapshot?: { id: string; canonicalHash: string },
): ContinuityStalenessComparison {
  const result: ContinuityStalenessComparison = {
    status: "unverifiable",
    reasons: [reason],
    target,
    frozen,
    snapshotId: snapshot?.id ?? null,
    snapshotCanonicalHash: snapshot?.canonicalHash ?? null,
    snapshotIntegrity: integrity,
    inputFingerprintMatches: null,
    comparisonFingerprint: null,
    currentComparisonFingerprint: null,
    requestIdentityCompared: false,
    changedMaterialIds: [],
    removedMaterialIds: [],
    addedMaterialIds: [],
    deltas: [],
    regenerationFrontier: [],
    comparedReferenceHashes: [],
    currentReferenceHashes: [],
    unverifiableMaterialIds: [],
  };
  return deepFreeze(result);
}

interface SnapshotSlot {
  materialId: string;
  contentHash: string;
  semanticRole: MaterialSemanticRole;
  order: number;
}

function snapshotSlots(snapshot: GenerationSnapshot): SnapshotSlot[] {
  return [...snapshot.references]
    .map((reference) => ({
      materialId: reference.materialId,
      contentHash: reference.contentHash,
      semanticRole: reference.semanticRole,
      order: reference.order,
    }))
    .sort(
      (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
    );
}

const NODE_RANK: Record<ContinuityStalenessNode["kind"], number> = {
  asset: 0,
  derived_asset: 0,
  storyboard: 1,
  video_track: 2,
  image_flow: 3,
  candidate: 3,
};

function deltaReasonCode(delta: ContinuityStalenessDelta): ContinuityStalenessReasonCode {
  if (delta.kind === "changed") return "material_changed";
  if (delta.kind === "removed") return "material_removed";
  return "material_added";
}

function buildFrontier(
  deltas: readonly ContinuityStalenessDelta[],
  identityReasons: readonly ContinuityStalenessReasonCode[],
  target: ContinuityStalenessNode,
): ContinuityStalenessFrontierNode[] {
  const byNode = new Map<string, ContinuityStalenessFrontierNode>();
  for (const delta of deltas) {
    const node = delta.source ?? target;
    const key = `${node.kind}\u0000${node.id}`;
    const reason: ContinuityStalenessFrontierNode["reason"] =
      delta.source === null ? "target" : "material_source";
    const materialId = delta.currentMaterialId ?? delta.snapshotMaterialId;
    const reasonCode = deltaReasonCode(delta);
    const existing = byNode.get(key);
    if (existing) {
      if (materialId && !existing.materialIds.includes(materialId)) {
        existing.materialIds.push(materialId);
      }
      if (!existing.reasons.includes(reasonCode)) existing.reasons.push(reasonCode);
      if (reason === "target") existing.reason = "target";
      continue;
    }
    byNode.set(key, {
      kind: node.kind,
      id: node.id,
      reason,
      materialIds: materialId ? [materialId] : [],
      reasons: [reasonCode],
    });
  }
  if (identityReasons.length > 0) {
    const key = `${target.kind}\u0000${target.id}`;
    const existing = byNode.get(key);
    if (existing) {
      for (const reason of identityReasons) {
        if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
      }
      existing.reason = "target";
    } else {
      byNode.set(key, {
        kind: target.kind,
        id: target.id,
        reason: "target",
        materialIds: [],
        reasons: [...identityReasons],
      });
    }
  }
  return [...byNode.values()].sort(
    (left, right) =>
      NODE_RANK[left.kind] - NODE_RANK[right.kind] || left.id.localeCompare(right.id),
  );
}

function identityReasonsFor(
  identity: ContinuityRequestIdentity | undefined,
  snapshot: GenerationSnapshot,
): ContinuityStalenessReasonCode[] {
  const reasons = new Set<ContinuityStalenessReasonCode>();
  if (identity === undefined) return [];
  if (identity.mode !== undefined && identity.mode !== snapshot.mode) {
    reasons.add("mode_changed");
  }
  if (identity.profileId !== undefined && identity.profileId !== snapshot.profileRef.profileId) {
    reasons.add("profile_changed");
  }
  if (
    identity.profileVersion !== undefined &&
    identity.profileVersion !== snapshot.profileRef.profileVersion
  ) {
    reasons.add("profile_changed");
  }
  if (
    identity.workflowHash !== undefined &&
    (identity.workflowHash ?? null) !== (snapshot.workflowHash ?? null)
  ) {
    reasons.add("workflow_changed");
  }
  return [...reasons];
}

function computeComparison(input: CompareContinuitySnapshotInput): ContinuityStalenessComparison {
  const snapshot = input.snapshot;
  const frozenSlots = snapshotSlots(snapshot);
  // Text materials are deliberately outside the comparison: prompt and
  // visualSpec prose (aliases, descriptions) are not visual identity.
  const currentMaterials = input.currentMaterials.filter(
    (material) => material.modality !== "text",
  );
  const frozenUsed = frozenSlots.map(() => false);
  const currentUsed = currentMaterials.map(() => false);
  const deltas: ContinuityStalenessDelta[] = [];

  // Phase 1 — identical bodies match regardless of order or revision, so a
  // changed `updatedAt` alone can never be mistaken for a visual change.
  const currentByBody = new Map<string, number[]>();
  currentMaterials.forEach((material, index) => {
    if (material.contentHash === null) return;
    const key = `${material.semanticRole}\u0000${material.contentHash}`;
    const bucket = currentByBody.get(key);
    if (bucket) bucket.push(index);
    else currentByBody.set(key, [index]);
  });
  frozenSlots.forEach((slot, index) => {
    const bucket = currentByBody.get(`${slot.semanticRole}\u0000${slot.contentHash}`);
    const currentIndex = bucket?.shift();
    if (currentIndex === undefined) return;
    frozenUsed[index] = true;
    currentUsed[currentIndex] = true;
  });

  // Phase 2 — within a semantic role the remaining slots pair positionally, so
  // a swapped body is reported as `changed` (same responsibility, new body).
  const remainingFrozenByRole = new Map<MaterialSemanticRole, number[]>();
  frozenSlots.forEach((slot, index) => {
    if (frozenUsed[index]) return;
    const bucket = remainingFrozenByRole.get(slot.semanticRole) ?? [];
    bucket.push(index);
    remainingFrozenByRole.set(slot.semanticRole, bucket);
  });
  const remainingCurrentByRole = new Map<MaterialSemanticRole, number[]>();
  currentMaterials.forEach((material, index) => {
    if (currentUsed[index]) return;
    const bucket = remainingCurrentByRole.get(material.semanticRole) ?? [];
    bucket.push(index);
    remainingCurrentByRole.set(material.semanticRole, bucket);
  });
  for (const [semanticRole, frozenIndexes] of remainingFrozenByRole) {
    const currentIndexes = remainingCurrentByRole.get(semanticRole) ?? [];
    const pairs = Math.min(frozenIndexes.length, currentIndexes.length);
    for (let position = 0; position < pairs; position += 1) {
      const frozenIndex = frozenIndexes[position];
      const currentIndex = currentIndexes[position];
      if (frozenIndex === undefined || currentIndex === undefined) break;
      const slot = frozenSlots[frozenIndex];
      const material = currentMaterials[currentIndex];
      if (slot === undefined || material === undefined) continue;
      frozenUsed[frozenIndex] = true;
      currentUsed[currentIndex] = true;
      deltas.push({
        kind: "changed",
        semanticRole,
        snapshotMaterialId: slot.materialId,
        currentMaterialId: material.materialId,
        snapshotContentHash: slot.contentHash,
        currentContentHash: material.contentHash,
        source: material.source,
        required: material.required,
      });
    }
  }

  // Phase 3 — leftovers are removals (sent, now gone) and additions (present,
  // never sent; only a required addition makes the candidate stale).
  frozenSlots.forEach((slot, index) => {
    if (frozenUsed[index]) return;
    deltas.push({
      kind: "removed",
      semanticRole: slot.semanticRole,
      snapshotMaterialId: slot.materialId,
      currentMaterialId: null,
      snapshotContentHash: slot.contentHash,
      currentContentHash: null,
      source: null,
      required: true,
    });
  });
  currentMaterials.forEach((material, index) => {
    if (currentUsed[index]) return;
    deltas.push({
      kind: "added",
      semanticRole: material.semanticRole,
      snapshotMaterialId: null,
      currentMaterialId: material.materialId,
      snapshotContentHash: null,
      currentContentHash: material.contentHash,
      source: material.source,
      required: material.required,
    });
  });

  const roleRank = new Map(
    [...new Set(deltas.map((delta) => delta.semanticRole))]
      .sort()
      .map((role, index) => [role, index]),
  );
  deltas.sort(
    (left, right) =>
      (roleRank.get(left.semanticRole) ?? 99) - (roleRank.get(right.semanticRole) ?? 99) ||
      (left.snapshotMaterialId ?? left.currentMaterialId ?? "").localeCompare(
        right.snapshotMaterialId ?? right.currentMaterialId ?? "",
      ),
  );

  const identityReasons = identityReasonsFor(input.currentRequestIdentity, snapshot);
  const changedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "changed" && delta.snapshotMaterialId !== null ? [delta.snapshotMaterialId] : [],
  );
  const removedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "removed" && delta.snapshotMaterialId !== null ? [delta.snapshotMaterialId] : [],
  );
  const addedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "added" && delta.currentMaterialId !== null ? [delta.currentMaterialId] : [],
  );
  const unverifiableMaterialIds = currentMaterials
    .filter((material) => material.contentHash === null)
    .map((material) => material.materialId);
  const stale =
    changedMaterialIds.length > 0 ||
    removedMaterialIds.length > 0 ||
    deltas.some((delta) => delta.kind === "added" && delta.required) ||
    identityReasons.length > 0;

  const frozenHashes = orderedReferenceHashes(frozenSlots);
  const currentHashes = orderedReferenceHashes(currentMaterials);
  const identity = input.currentRequestIdentity;
  const reasons = [
    ...new Set<ContinuityStalenessReasonCode>([
      ...deltas.flatMap((delta): ContinuityStalenessReasonCode[] =>
        delta.kind === "added" && !delta.required ? [] : [deltaReasonCode(delta)],
      ),
      ...(unverifiableMaterialIds.length > 0
        ? (["current_hash_unavailable"] as ContinuityStalenessReasonCode[])
        : []),
      ...identityReasons,
    ]),
  ];

  return {
    status: stale ? "stale" : "fresh",
    reasons,
    target: input.target,
    frozen: input.frozen === true,
    snapshotId: snapshot.snapshotId,
    snapshotCanonicalHash: snapshot.canonicalHash,
    snapshotIntegrity: "verified",
    inputFingerprintMatches: null,
    comparisonFingerprint: continuityComparisonFingerprint({
      mode: snapshot.mode,
      profileId: snapshot.profileRef.profileId,
      profileVersion: snapshot.profileRef.profileVersion,
      workflowHash: snapshot.workflowHash ?? null,
      referenceHashes: frozenHashes,
    }),
    currentComparisonFingerprint: continuityComparisonFingerprint({
      mode: identity?.mode ?? snapshot.mode,
      profileId: identity?.profileId ?? snapshot.profileRef.profileId,
      profileVersion: identity?.profileVersion ?? snapshot.profileRef.profileVersion,
      workflowHash: identity?.workflowHash ?? snapshot.workflowHash ?? null,
      referenceHashes: currentHashes,
    }),
    requestIdentityCompared: identity !== undefined,
    changedMaterialIds,
    removedMaterialIds,
    addedMaterialIds,
    deltas,
    regenerationFrontier: buildFrontier(deltas, identityReasons, input.target),
    comparedReferenceHashes: frozenHashes,
    currentReferenceHashes: currentHashes,
    unverifiableMaterialIds,
  };
}

function comparisonCacheKey(input: CompareContinuitySnapshotInput): string {
  return canonicalJsonStringify({
    snapshot: input.snapshot.canonicalHash,
    mode: input.snapshot.mode,
    profileRef: input.snapshot.profileRef,
    workflowHash: input.snapshot.workflowHash ?? null,
    references: snapshotSlots(input.snapshot).map((slot) => [
      slot.semanticRole,
      slot.order,
      slot.contentHash,
    ]),
    current: input.currentMaterials.map((material) => [
      material.materialId,
      material.contentHash,
      material.modality,
      material.semanticRole,
      material.order,
      material.required,
      material.source,
    ]),
    target: input.target,
    identity: input.currentRequestIdentity ?? null,
    frozen: input.frozen === true,
  });
}

/** In-process pure memo, keyed by the compared hashes and material identities. */
const comparisonCache = new Map<string, ContinuityStalenessComparison>();

/** Pure comparison of a frozen snapshot against the current effective closure. */
export function compareContinuitySnapshot(
  input: CompareContinuitySnapshotInput,
): ContinuityStalenessComparison {
  const key = comparisonCacheKey(input);
  const cached = comparisonCache.get(key);
  if (cached) return cached;
  const computed = deepFreeze(computeComparison(input));
  if (comparisonCache.size >= COMPARISON_CACHE_LIMIT) {
    const oldest = comparisonCache.keys().next().value;
    if (oldest !== undefined) comparisonCache.delete(oldest);
  }
  comparisonCache.set(key, computed);
  return computed;
}

interface FrozenRequest {
  target: ContinuityStalenessNode;
  closure: { kind: "storyboard" | "video_track"; id: string } | null;
  snapshotJson: string | null;
  inputFingerprint: string | null;
  prompt: string;
  model: string | null;
  durationSec: number;
  frozen: boolean;
}

type FrozenRequestLoad = { found: FrozenRequest } | { missing: ContinuityStalenessNode };

function mediaCandidateFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
    .get();
  if (!row) return { missing: { kind: "candidate", id: candidateId } };
  const nodeKind =
    row.targetKind === "asset" ||
    row.targetKind === "derived_asset" ||
    row.targetKind === "storyboard" ||
    row.targetKind === "image_flow"
      ? row.targetKind
      : "candidate";
  return {
    found: {
      target: { kind: nodeKind, id: row.targetId },
      // Only storyboard image candidates resolve through a continuity closure:
      // asset / derived-asset / image-flow candidates have no upstream visual
      // material closure in the current compile path.
      closure:
        row.targetKind === "storyboard" && row.mediaKind === "image"
          ? { kind: "storyboard", id: row.targetId }
          : null,
      snapshotJson: row.generationSnapshotRef,
      inputFingerprint: row.inputFingerprint,
      prompt: row.prompt ?? "",
      model: row.model,
      durationSec: 0,
      frozen: IN_FLIGHT_MEDIA_STATES.has(row.state),
    },
  };
}

function videoCandidateFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(videoCandidates)
    .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
    .get();
  if (!row) return { missing: { kind: "candidate", id: candidateId } };
  return {
    found: {
      target: { kind: "video_track", id: row.trackId },
      closure: { kind: "video_track", id: row.trackId },
      snapshotJson: row.generationSnapshotRef,
      inputFingerprint: row.inputFingerprint,
      prompt: "",
      model: row.remoteModel,
      durationSec: row.durationSec,
      frozen: IN_FLIGHT_VIDEO_STATES.has(row.state),
    },
  };
}

function noSnapshotForTarget(target: ContinuityStalenessNode): FrozenRequestLoad {
  return {
    found: {
      target,
      closure: null,
      snapshotJson: null,
      inputFingerprint: null,
      prompt: "",
      model: null,
      durationSec: 0,
      frozen: false,
    },
  };
}

function selectedStoryboardCandidate(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .get();
  if (!row) return noSnapshotForTarget({ kind: "storyboard", id: storyboardId });
  return mediaCandidateFrozenRequest(db, projectId, row.id);
}

function trackFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  videoTrackId: string,
): FrozenRequestLoad {
  const target: ContinuityStalenessNode = { kind: "video_track", id: videoTrackId };
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
    .get();
  if (!track) return { missing: target };
  if (track.selectedCandidateId) {
    const selected = videoCandidateFrozenRequest(db, projectId, track.selectedCandidateId);
    if ("found" in selected) return selected;
  }
  const latest = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, videoTrackId),
        isNotNull(videoCandidates.generationSnapshotRef),
      ),
    )
    .orderBy(desc(videoCandidates.createdAt))
    .limit(1)
    .get();
  if (latest) return videoCandidateFrozenRequest(db, projectId, latest.id);
  return {
    found: {
      target,
      closure: { kind: "video_track", id: videoTrackId },
      snapshotJson: track.generationSnapshotRef,
      inputFingerprint: null,
      prompt: "",
      model: track.model,
      durationSec: track.durationSec,
      frozen: IN_FLIGHT_TRACK_STATES.has(track.state),
    },
  };
}

function loadFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  target: ContinuityStalenessTarget,
): FrozenRequestLoad {
  switch (target.kind) {
    case "media_candidate":
      return mediaCandidateFrozenRequest(db, projectId, target.candidateId);
    case "video_candidate":
      return videoCandidateFrozenRequest(db, projectId, target.candidateId);
    case "storyboard": {
      const node: ContinuityStalenessNode = { kind: "storyboard", id: target.storyboardId };
      if (!target.candidateId) {
        return selectedStoryboardCandidate(db, projectId, target.storyboardId);
      }
      const loaded = mediaCandidateFrozenRequest(db, projectId, target.candidateId);
      if ("missing" in loaded) return { missing: node };
      return loaded.found.target.kind === "storyboard" &&
        loaded.found.target.id === target.storyboardId
        ? loaded
        : { missing: node };
    }
    case "video_track": {
      const node: ContinuityStalenessNode = { kind: "video_track", id: target.videoTrackId };
      if (!target.candidateId) {
        return trackFrozenRequest(db, projectId, target.videoTrackId);
      }
      const loaded = videoCandidateFrozenRequest(db, projectId, target.candidateId);
      if ("missing" in loaded) return { missing: node };
      return loaded.found.target.id === target.videoTrackId ? loaded : { missing: node };
    }
  }
}

/** Current effective materials of a storyboard/track closure, keyed like the compiler. */
function currentMaterialsForClosure(
  db: MarkArtLandDb,
  projectId: string,
  closure: NonNullable<FrozenRequest["closure"]>,
): { materials: ContinuityCurrentMaterial[]; found: boolean } {
  const resolution =
    closure.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, { projectId, storyboardId: closure.id })
      : resolveVideoTrackContinuityReferences(db, { projectId, videoTrackId: closure.id });
  if (resolution.diagnostics.some((diagnostic) => diagnostic.code === "not_found")) {
    return { materials: [], found: false };
  }
  return {
    materials: resolution.references.map((reference) => currentMaterialForFact(reference)),
    found: true,
  };
}

function currentMaterialForFact(reference: ContinuityReferenceFact): ContinuityCurrentMaterial {
  return {
    materialId: continuityMaterialId({
      sourceKind: reference.sourceKind,
      sourceId: reference.sourceId,
      revision: reference.revision,
      contentHash: reference.contentHash,
      semanticRole: reference.semanticRole,
    }),
    contentHash: reference.contentHash,
    modality: reference.modality,
    semanticRole: reference.semanticRole,
    order: reference.order,
    required: reference.required,
    source: sourceNodeForFact(reference),
  };
}

/**
 * The node owning a current fact's body. `legacy_path` frames belong to the
 * track row itself and name no independently regenerable node.
 */
function sourceNodeForFact(reference: ContinuityReferenceFact): ContinuityStalenessNode | null {
  if (reference.sourceKind === "asset") return { kind: "asset", id: reference.sourceId };
  if (reference.sourceKind === "derived_asset") {
    return { kind: "derived_asset", id: reference.sourceId };
  }
  if (reference.sourceKind === "storyboard_image") {
    return { kind: "storyboard", id: reference.sourceId };
  }
  return null;
}

const SNAPSHOT_KEYS = new Set(GENERATION_SNAPSHOT_KEYS);

/**
 * Frozen image snapshots are stored with an extra `projectionDiagnostics` key
 * (`frozenImageSnapshot` in `workers.ts`) that the strict snapshot schema
 * rejects. Only schema-known keys are identity — `computeSnapshotCanonicalHash`
 * projects onto exactly those — so unknown keys are dropped before the body is
 * handed to the shared verification path.
 */
function knownSnapshotJson(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const known: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (SNAPSHOT_KEYS.has(key)) known[key] = value;
    }
    return JSON.stringify(known);
  } catch {
    return null;
  }
}

/**
 * Hash-based staleness of one frozen continuity request against the current
 * effective materials of its storyboard/track closure. Read-only: it selects,
 * compares and reports — it never queues, deletes, selects or freezes anything.
 */
export function resolveContinuityStaleness(
  db: MarkArtLandDb,
  input: ResolveContinuityStalenessInput,
): ContinuityStalenessComparison {
  const loaded = loadFrozenRequest(db, input.projectId, input.target);
  if ("missing" in loaded) {
    return unverifiableComparison("target_not_found", loaded.missing, false, "legacy_unverifiable");
  }
  const request = loaded.found;
  if (!request.snapshotJson) {
    return unverifiableComparison(
      "no_snapshot",
      request.target,
      request.frozen,
      "legacy_unverifiable",
    );
  }
  const sanitized = knownSnapshotJson(request.snapshotJson);
  if (sanitized === null) {
    return unverifiableComparison(
      "snapshot_unverifiable",
      request.target,
      request.frozen,
      "snapshot_unverifiable",
    );
  }
  const integrity = verifyFrozenVideoSnapshot(sanitized, {
    prompt: request.prompt,
    durationSec: request.durationSec,
    model: request.model,
  });
  if (integrity.status !== "verified") {
    return unverifiableComparison(
      integrity.status === "legacy_unverifiable" ? "no_snapshot" : "snapshot_unverifiable",
      request.target,
      request.frozen,
      integrity.status,
    );
  }
  const snapshot = GenerationSnapshotSchema.parse(JSON.parse(sanitized));
  const verifiedSnapshot = { id: snapshot.snapshotId, canonicalHash: integrity.canonicalHash };
  if (!request.closure) {
    return unverifiableComparison(
      "closure_unavailable",
      request.target,
      request.frozen,
      "verified",
      verifiedSnapshot,
    );
  }
  const closure = currentMaterialsForClosure(db, input.projectId, request.closure);
  if (!closure.found) {
    return unverifiableComparison(
      "target_not_found",
      request.target,
      request.frozen,
      "verified",
      verifiedSnapshot,
    );
  }
  const comparison = compareContinuitySnapshot({
    snapshot,
    currentMaterials: closure.materials,
    target: request.target,
    frozen: request.frozen,
    ...(input.currentRequestIdentity
      ? { currentRequestIdentity: input.currentRequestIdentity }
      : {}),
  });
  return deepFreeze({
    ...comparison,
    inputFingerprintMatches:
      request.inputFingerprint === null
        ? null
        : request.inputFingerprint === integrity.inputFingerprint,
    snapshotCanonicalHash: integrity.canonicalHash,
    snapshotIntegrity: "verified" as const,
  });
}

/** Test-only memo reset; the cache is pure and never changes a result. */
export function resetContinuityStalenessCache(): void {
  comparisonCache.clear();
}
