import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  storyboards,
  tasks,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import {
  GENERATION_SNAPSHOT_KEYS,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialModality,
  type MaterialSemanticRole,
  type SnapshotContinuity,
} from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { planAssetGeneration } from "./assetGenerationPolicy";
import { compileContinuityMaterials } from "./continuityMaterialCompiler";
import {
  type ContinuityStalenessNode,
  type ContinuityStalenessReasonCode,
  type ContinuityStalenessStatus,
  resolveContinuityStaleness,
} from "./continuityStaleness";
import {
  type MediaCandidateGateEvidence,
  type MediaCandidateGateStatus,
  type MediaCandidateManualProvenance,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";

/**
 * Read-only projection behind the production page's visual-consistency panel
 * (T-E06-F03-036). It composes the owners that already decided every fact —
 * `compileContinuityMaterials` (required/optional subjects and their semantic
 * roles), the frozen `GenerationSnapshot` carried by a candidate (what was
 * ACTUALLY sent, per reference, including the provider-facing role),
 * `resolveMediaCandidateGateEvidence` (the visual gate state) and
 * `resolveContinuityStaleness` (hash-based staleness and the minimal
 * regeneration frontier). This module never re-derives a hash, a similarity, a
 * capacity or a gate verdict; it only joins the owner outputs and reports the
 * stable codes those owners produced.
 */

/** The seven stable codes every generation entrypoint shares (design D-017/D-016). */
export const VISUAL_CONTINUITY_DESIGN_CODES = [
  "reference_unavailable",
  "ambiguous_identity",
  "reference_capacity_insufficient",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "candidate_visual_mismatch",
  "unverifiable_legacy",
] as const;
export type VisualContinuityDesignCode = (typeof VISUAL_CONTINUITY_DESIGN_CODES)[number];

/**
 * Read-model codes that describe a presentation fact rather than a generation
 * block. They are stable strings too, so the page never invents prose of its
 * own for a machine state.
 */
export const VISUAL_CONTINUITY_READ_CODES = [
  /**
   * A required material is absent from the frozen request and no frame carrier
   * could have discharged it.
   */
  "sent_carrier_missing",
  /** An optional material was left out of the frozen request. */
  "optional_material_reduced",
  /** The frozen request dropped an optional material without a recorded reason. */
  "reduction_reason_unrecorded",
  /** The gate evidence exists but no longer matches the candidate body/snapshot. */
  "visual_gate_stale",
  /** The candidate carries no usable gate evidence. */
  "visual_gate_unavailable",
  /** No frozen request is readable, so the sent carriers cannot be verified. */
  "no_visual_evidence",
  /** A closure material was added upstream after the request was frozen. */
  "material_added_since_freeze",
  /** The effective closure could not be compiled by its owner. */
  "closure_unavailable",
  /** Legacy row: the page offers an explicit repair/upgrade entry instead of a pass. */
  "repair_available",
] as const;
export type VisualContinuityReadCode = (typeof VISUAL_CONTINUITY_READ_CODES)[number];

export type VisualContinuityCode = VisualContinuityDesignCode | VisualContinuityReadCode;

const DESIGN_CODE_SET: ReadonlySet<string> = new Set<string>(VISUAL_CONTINUITY_DESIGN_CODES);

export function isVisualContinuityDesignCode(code: string): code is VisualContinuityDesignCode {
  return DESIGN_CODE_SET.has(code);
}

export type VisualContinuityTargetKind = "asset" | "derived_asset" | "storyboard" | "video_track";

export const VISUAL_CONTINUITY_TARGET_KINDS: readonly VisualContinuityTargetKind[] = [
  "asset",
  "derived_asset",
  "storyboard",
  "video_track",
];

export function isVisualContinuityTargetKind(value: string): value is VisualContinuityTargetKind {
  return (VISUAL_CONTINUITY_TARGET_KINDS as readonly string[]).includes(value);
}

/**
 * How one closure material reached the provider. `keyframe_discharge_unverified`
 * is the honest legacy state: a required material has no reference of its own,
 * but an old frozen request carried a frame-role carrier without persisting the
 * coverage proof.
 */
export type VisualContinuityCarrierKind =
  | "reference"
  | "keyframe"
  | "text"
  | "keyframe_discharge_unverified"
  | "not_carried"
  | "unverifiable";

export type VisualContinuityGateStatus = MediaCandidateGateStatus | "none";

/** What a candidate's gate permits. Mirrors the selection owner's rules exactly. */
export type VisualContinuitySelection =
  | "allowed"
  | "confirmation_required"
  | "blocked"
  | "already_selected";

export interface VisualContinuitySentFact {
  materialId: string;
  semanticRole: string;
  providerRole: string | null;
  contentHash: string;
  /** Subjects recorded for this exact transported body. */
  subjectIds?: string[];
  order: number;
}

export interface VisualContinuityMaterialFact {
  materialId: string;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  subjectIds: string[];
  required: boolean;
  contentHash: string | null;
  order: number;
}

export interface VisualContinuityReductionFact {
  materialId: string;
  reasonCode: string | null;
}

export interface VisualContinuityStaleFact {
  status: ContinuityStalenessStatus;
  reasons: ContinuityStalenessReasonCode[];
  frozen: boolean;
  changedMaterialIds: string[];
  removedMaterialIds: string[];
  addedMaterialIds: string[];
  unverifiableMaterialIds: string[];
  frontier: {
    kind: ContinuityStalenessNode["kind"];
    id: string;
    reason: "material_source" | "target";
    materialIds: string[];
    reasons: ContinuityStalenessReasonCode[];
  }[];
}

export interface VisualContinuityCandidateFact {
  candidateId: string;
  state: string;
  selected: boolean;
  createdAt: number;
  gate: MediaCandidateGateEvidence;
  /** Ordered references the frozen request actually sent; null when unreadable. */
  sent: VisualContinuitySentFact[] | null;
  /** The mode the frozen request used, when readable. */
  mode: string | null;
  /** D-009 carrier proof, absent only on legacy snapshots. */
  continuity?: SnapshotContinuity | null;
  reductions: VisualContinuityReductionFact[];
  /** Present only for the candidate the item answers for (bounded read cost). */
  stale: VisualContinuityStaleFact | null;
}

export interface VisualContinuityItemFacts {
  targetKind: VisualContinuityTargetKind;
  targetId: string;
  label: string;
  closure:
    | { status: "available"; materials: VisualContinuityMaterialFact[] }
    | { status: "unavailable"; code: string; message: string };
  /** Newest first. */
  candidates: VisualContinuityCandidateFact[];
  /** A server-reported block (capacity, missing reference, confirmation…) for the last attempt. */
  blocked: { code: string; detail: string } | null;
}

export interface VisualContinuityCarrierView {
  materialId: string;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  subjectIds: string[];
  required: boolean;
  contentHash: string | null;
  carrier: VisualContinuityCarrierKind;
  /** The actual carrier identity the frozen request sent, when it was sent. */
  sent: VisualContinuitySentFact | null;
  reduced: boolean;
  reductionReason: string | null;
  addedSinceFreeze: boolean;
}

export interface VisualContinuityCandidateView {
  candidateId: string;
  state: string;
  selected: boolean;
  createdAt: number;
  gateStatus: MediaCandidateGateStatus;
  stale: boolean;
  runId: string | null;
  expectedFingerprint: string | null;
  policyVersion: string;
  manual: MediaCandidateManualProvenance | null;
  /** The mode the frozen request used, when it is readable. */
  mode: string | null;
  selection: VisualContinuitySelection;
  sentCarrierCount: number | null;
  codes: VisualContinuityCode[];
}

export interface VisualContinuityItemView {
  targetKind: VisualContinuityTargetKind;
  targetId: string;
  label: string;
  gateStatus: VisualContinuityGateStatus;
  effectiveCandidateId: string | null;
  candidates: VisualContinuityCandidateView[];
  carriers: VisualContinuityCarrierView[];
  reductions: { materialId: string; semanticRole: MaterialSemanticRole; reason: string | null }[];
  /** Required subjects the frozen request provably did not carry. */
  uncheckedRequiredSubjectIds: string[];
  stale: VisualContinuityStaleFact | null;
  legacy: boolean;
  repair: { available: boolean; kind: "legacy_backfill" | null };
  blocked: { code: string; detail: string } | null;
  codes: VisualContinuityCode[];
  /** The owner code when the effective closure could not be compiled. */
  closureCode: string | null;
  /** Minimal regeneration entry points (D-015) — never triggered automatically. */
  regeneration: VisualContinuityStaleFact["frontier"];
}

const FRAME_ROLE_PATTERN = /frame/i;

function carrierKindFor(
  material: VisualContinuityMaterialFact,
  sent: VisualContinuitySentFact,
): VisualContinuityCarrierKind {
  if (material.modality === "text") return "text";
  const role = sent.providerRole ?? sent.semanticRole;
  return FRAME_ROLE_PATTERN.test(role) ? "keyframe" : "reference";
}

/**
 * Mirrors `gateAllowsSelection` in the selection owner: a stale or failed
 * candidate is never selectable, warn/unavailable needs a strict confirmation,
 * and an already-current candidate is an idempotent repeat. Staleness and a
 * failed gate are reported before "already selected" so a canonical that lost
 * its evidence shows up as needing attention instead of as a settled choice.
 */
export function selectionForCandidate(
  fact: Pick<VisualContinuityCandidateFact, "state" | "selected" | "gate">,
): VisualContinuitySelection {
  if (fact.gate.stale) return "blocked";
  if (fact.gate.status === "fail") return "blocked";
  if (fact.state !== "succeeded") return "blocked";
  if (fact.selected) return "already_selected";
  if (fact.gate.status === "warn" || fact.gate.status === "unavailable") {
    return "confirmation_required";
  }
  return "allowed";
}

function candidateCodes(fact: VisualContinuityCandidateFact): VisualContinuityCode[] {
  const codes: VisualContinuityCode[] = [];
  if (fact.gate.status === "fail") codes.push("candidate_visual_mismatch");
  if (fact.gate.status === "warn" || fact.gate.status === "unavailable") {
    codes.push("visual_gate_confirmation_required");
  }
  if (fact.gate.status === "unavailable") codes.push("visual_gate_unavailable");
  if (fact.gate.stale) codes.push("visual_gate_stale");
  if (fact.gate.status === "legacy_unverifiable") codes.push("unverifiable_legacy");
  if (fact.sent === null) codes.push("no_visual_evidence");
  return codes;
}

/**
 * The pure projection: owner facts in, panel view out. Everything the page
 * shows is decided here from facts some owner already produced.
 */
export function projectVisualContinuityItem(
  facts: VisualContinuityItemFacts,
): VisualContinuityItemView {
  const candidates = [...facts.candidates].sort((a, b) => b.createdAt - a.createdAt);
  const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
  const sent = effective?.sent ?? null;
  const sentByMaterial = new Map<string, VisualContinuitySentFact>();
  for (const reference of sent ?? []) sentByMaterial.set(reference.materialId, reference);
  const frameCarrierSent = (sent ?? []).some(
    (reference) =>
      FRAME_ROLE_PATTERN.test(reference.providerRole ?? "") ||
      FRAME_ROLE_PATTERN.test(reference.semanticRole),
  );
  const addedSinceFreeze = new Set(effective?.stale?.addedMaterialIds ?? []);
  const reductionByMaterial = new Map<string, string | null>();
  for (const reduction of effective?.reductions ?? []) {
    reductionByMaterial.set(reduction.materialId, reduction.reasonCode);
  }
  const materials = facts.closure.status === "available" ? facts.closure.materials : [];
  const codes: VisualContinuityCode[] = [];
  const uncheckedRequiredSubjectIds: string[] = [];
  const carriers: VisualContinuityCarrierView[] = [];
  const reductions: VisualContinuityItemView["reductions"] = [];

  for (const material of materials) {
    const reference = sentByMaterial.get(material.materialId) ?? null;
    let carrier: VisualContinuityCarrierKind;
    let reduced = false;
    let reductionReason: string | null = null;
    if (sent === null) {
      carrier = "unverifiable";
    } else if (reference) {
      carrier = carrierKindFor(material, reference);
    } else if (addedSinceFreeze.has(material.materialId)) {
      // Added upstream after the freeze: that is staleness, not a reduction.
      carrier = "not_carried";
    } else if (!material.required) {
      carrier = "not_carried";
      reduced = true;
      reductionReason = reductionByMaterial.get(material.materialId) ?? null;
      if (reductionReason === null) codes.push("reduction_reason_unrecorded");
    } else if (frameCarrierSent && effective !== null && !effective.continuity) {
      carrier = "keyframe_discharge_unverified";
    } else if (frameCarrierSent && effective?.continuity) {
      const covered = material.subjectIds.map((subjectId) =>
        effective.continuity?.coverage.find((entry) => entry.subjectId === subjectId),
      );
      if (covered.length > 0 && covered.every((entry) => entry !== undefined)) {
        carrier = covered.some((entry) => entry?.kind === "keyframe") ? "keyframe" : "reference";
      } else {
        carrier = "not_carried";
        codes.push("sent_carrier_missing");
      }
    } else {
      carrier = "not_carried";
      codes.push("sent_carrier_missing");
    }
    if (reduced) {
      reductions.push({
        materialId: material.materialId,
        semanticRole: material.semanticRole,
        reason: reductionReason,
      });
      codes.push("optional_material_reduced");
    }
    if (material.required && carrier === "not_carried") {
      uncheckedRequiredSubjectIds.push(...material.subjectIds);
    }
    if (addedSinceFreeze.has(material.materialId)) codes.push("material_added_since_freeze");
    carriers.push({
      materialId: material.materialId,
      semanticRole: material.semanticRole,
      modality: material.modality,
      subjectIds: [...material.subjectIds],
      required: material.required,
      contentHash: material.contentHash,
      carrier,
      sent: reference,
      reduced,
      reductionReason,
      addedSinceFreeze: addedSinceFreeze.has(material.materialId),
    });
  }

  const stale = effective?.stale ?? null;
  const legacy =
    effective === null
      ? true
      : effective.gate.status === "legacy_unverifiable" ||
        (effective.sent === null && stale?.status === "unverifiable");
  if (legacy) codes.push("unverifiable_legacy");
  if (stale?.status === "stale") codes.push("visual_gate_stale");
  if (facts.closure.status === "unavailable") {
    codes.push("closure_unavailable");
    if (isVisualContinuityDesignCode(facts.closure.code)) codes.push(facts.closure.code);
  }
  if (facts.blocked && isVisualContinuityDesignCode(facts.blocked.code)) {
    codes.push(facts.blocked.code);
  }
  if (legacy) codes.push("repair_available");
  if (effective) codes.push(...candidateCodes(effective));

  const uniqueCodes = [...new Set(codes)];

  return {
    targetKind: facts.targetKind,
    targetId: facts.targetId,
    label: facts.label,
    gateStatus: effective?.gate.status ?? "none",
    effectiveCandidateId: effective?.candidateId ?? null,
    candidates: candidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      state: candidate.state,
      selected: candidate.selected,
      createdAt: candidate.createdAt,
      gateStatus: candidate.gate.status,
      stale: candidate.gate.stale,
      runId: candidate.gate.runId,
      expectedFingerprint: candidate.gate.expectedFingerprint,
      policyVersion: candidate.gate.policyVersion,
      manual: candidate.gate.manual,
      mode: candidate.mode,
      selection: selectionForCandidate(candidate),
      sentCarrierCount: candidate.sent?.length ?? null,
      codes: candidateCodes(candidate),
    })),
    carriers,
    reductions,
    uncheckedRequiredSubjectIds: [...new Set(uncheckedRequiredSubjectIds)],
    stale,
    legacy,
    repair: { available: legacy, kind: legacy ? "legacy_backfill" : null },
    blocked: facts.blocked,
    codes: uniqueCodes,
    closureCode: facts.closure.status === "unavailable" ? facts.closure.code : null,
    regeneration: stale?.frontier ?? [],
  };
}

/* ── fact loading (DB reads + owner calls only) ──────────────────────────── */

const SNAPSHOT_KEYS: ReadonlySet<string> = new Set(GENERATION_SNAPSHOT_KEYS);

/**
 * Frozen image snapshots may carry extra keys (e.g. `projectionDiagnostics`) the
 * strict schema rejects; only schema-known keys are identity, so unknown keys are
 * dropped before parsing — the same projection `continuityStaleness` applies.
 */
function readFrozenSnapshot(raw: string | null): GenerationSnapshot | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const known: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (SNAPSHOT_KEYS.has(key)) known[key] = entry;
    }
    const result = GenerationSnapshotSchema.safeParse(known);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function sentReferences(snapshot: GenerationSnapshot | null): {
  sent: VisualContinuitySentFact[] | null;
  mode: string | null;
  continuity: SnapshotContinuity | null;
} {
  if (!snapshot) return { sent: null, mode: null, continuity: null };
  return {
    sent: snapshot.references.map((reference) => ({
      materialId: reference.materialId,
      semanticRole: reference.semanticRole,
      providerRole: reference.providerRole ?? null,
      contentHash: reference.contentHash,
      ...(reference.subjectIds ? { subjectIds: [...reference.subjectIds] } : {}),
      order: reference.order,
    })),
    mode: snapshot.mode,
    continuity: snapshot.continuity ?? null,
  };
}

function staleFacts(
  comparison: ReturnType<typeof resolveContinuityStaleness>,
): VisualContinuityStaleFact {
  return {
    status: comparison.status,
    reasons: [...comparison.reasons],
    frozen: comparison.frozen,
    changedMaterialIds: [...comparison.changedMaterialIds],
    removedMaterialIds: [...comparison.removedMaterialIds],
    addedMaterialIds: [...comparison.addedMaterialIds],
    unverifiableMaterialIds: [...comparison.unverifiableMaterialIds],
    frontier: comparison.regenerationFrontier.map((node) => ({
      kind: node.kind,
      id: node.id,
      reason: node.reason,
      materialIds: [...node.materialIds],
      reasons: [...node.reasons],
    })),
  };
}

/** The latest failed generation task for one target, when it reported a stable code. */
function blockedForTarget(
  db: MarkArtLandDb,
  projectId: string,
  kind: string,
  id: string,
  types: readonly string[],
): { code: string; detail: string } | null {
  const rows = db
    .select({
      type: tasks.type,
      state: tasks.state,
      failureReason: tasks.failureReason,
      relatedObject: tasks.relatedObject,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.state, "failed")))
    .orderBy(desc(tasks.createdAt))
    .all();
  const row = rows.find(
    (candidate) =>
      types.includes(candidate.type) &&
      candidate.relatedObject?.kind === kind &&
      candidate.relatedObject.id === id,
  );
  const failureReason = row?.failureReason?.trim();
  if (!failureReason) return null;
  const code = failureReason.split(":", 1)[0]?.trim() ?? "";
  if (!code) return null;
  return { code, detail: failureReason };
}

function selectedImageCandidate(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: "asset" | "derived_asset",
  targetId: string,
): { candidateId: string; contentHash: string | null } | null {
  const rows = db
    .select({ id: mediaCandidates.id, filePath: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, targetKind),
        eq(mediaCandidates.targetId, targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .all();
  const candidate = rows[0];
  if (!candidate?.filePath) return null;
  const hashes = [
    ...new Set(
      db
        .select({ sha256: mediaAssetVersions.sha256 })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, candidate.filePath))
        .all()
        .map((row) => row.sha256),
    ),
  ];
  return {
    candidateId: candidate.id,
    contentHash: hashes.length === 1 ? (hashes[0] ?? null) : null,
  };
}

function assetClosureFacts(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: "asset" | "derived_asset"; id: string },
): { closure: VisualContinuityItemFacts["closure"]; label: string } | null {
  if (target.kind === "asset") {
    const row = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, target.id)))
      .get();
    if (!row) return null;
    return planAssetClosure(db, projectId, {
      kind: "asset",
      id: target.id,
      label: row.name,
      type: row.type,
      structured: row.structured,
    });
  }
  const row = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, target.id)))
    .get();
  if (!row) return null;
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
    .get();
  return planAssetClosure(db, projectId, {
    kind: "derived_asset",
    id: target.id,
    label: row.name,
    type: base?.type ?? "",
    structured: base?.structured ?? {},
  });
}

function planAssetClosure(
  db: MarkArtLandDb,
  projectId: string,
  target: {
    kind: "asset" | "derived_asset";
    id: string;
    label: string;
    type: string;
    structured: Record<string, unknown>;
  },
): { closure: VisualContinuityItemFacts["closure"]; label: string } {
  const { type } = target;
  if (type !== "character" && type !== "scene" && type !== "prop") {
    return {
      label: target.label,
      closure: {
        status: "unavailable",
        code: "reference_unavailable",
        message: `${target.kind} ${target.id} has no supported visual asset type`,
      },
    };
  }
  const canonical = selectedImageCandidate(db, projectId, target.kind, target.id);
  const planned = planAssetGeneration({
    asset: { id: target.id, type, structured: target.structured },
    canonicalImage: canonical,
  });
  if (!planned.ok) {
    return {
      label: target.label,
      closure: { status: "unavailable", code: planned.code, message: planned.message },
    };
  }
  return {
    label: target.label,
    closure: {
      status: "available",
      materials: planned.value.manifest.materials.map((material) => ({
        materialId: material.materialId,
        semanticRole: material.semanticRole,
        modality: material.modality,
        subjectIds: [...material.subjectIds],
        required: material.required,
        contentHash: material.contentHash ?? null,
        order: material.order,
      })),
    },
  };
}

function closureFactsFromCompiler(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: "storyboard"; id: string } | { kind: "video_track"; id: string },
): VisualContinuityItemFacts["closure"] {
  const compiled = compileContinuityMaterials(db, { projectId, target });
  if (!compiled.ok) {
    return { status: "unavailable", code: compiled.code, message: compiled.message };
  }
  return {
    status: "available",
    materials: compiled.value.manifest.materials.map((material) => ({
      materialId: material.materialId,
      semanticRole: material.semanticRole,
      modality: material.modality,
      subjectIds: [...material.subjectIds],
      required: material.required,
      contentHash: material.contentHash ?? null,
      order: material.order,
    })),
  };
}

function mediaCandidateFacts(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    targetKind: "asset" | "derived_asset" | "storyboard";
    targetId: string;
  },
): VisualContinuityCandidateFact[] {
  const rows = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, "image"),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .all();
  return rows.map((row) => {
    const { sent, mode, continuity } = sentReferences(
      readFrozenSnapshot(row.generationSnapshotRef),
    );
    return {
      candidateId: row.id,
      state: row.state,
      selected: row.selected,
      createdAt: row.createdAt,
      gate: resolveMediaCandidateGateEvidence(db, {
        projectId: input.projectId,
        candidateKind: "media_candidate",
        candidateId: row.id,
        filePath: row.filePath,
        generationSnapshotRef: row.generationSnapshotRef,
        inputFingerprint: row.inputFingerprint,
        legacyErrorReason: row.errorReason,
      }),
      sent,
      mode,
      continuity,
      reductions: [],
      stale: null,
    };
  });
}

function videoCandidateFacts(
  db: MarkArtLandDb,
  input: { projectId: string; trackId: string },
): VisualContinuityCandidateFact[] {
  const rows = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, input.projectId),
        eq(videoCandidates.trackId, input.trackId),
      ),
    )
    .orderBy(desc(videoCandidates.createdAt))
    .all();
  return rows.map((row) => {
    const { sent, mode, continuity } = sentReferences(
      readFrozenSnapshot(row.generationSnapshotRef),
    );
    return {
      candidateId: row.id,
      state: row.state === "succeeded" ? "succeeded" : row.state,
      selected: false,
      createdAt: row.createdAt,
      gate: resolveMediaCandidateGateEvidence(db, {
        projectId: input.projectId,
        candidateKind: "video_candidate",
        candidateId: row.id,
        filePath: row.filePath,
        generationSnapshotRef: row.generationSnapshotRef,
        inputFingerprint: row.inputFingerprint,
        legacyErrorReason: row.errorReason,
      }),
      sent,
      mode,
      continuity,
      reductions: [],
      stale: null,
    };
  });
}

export interface LoadVisualContinuityInput {
  projectId: string;
  /** Target rows the page is currently displaying; order is preserved. */
  targets: ReadonlyArray<{ kind: VisualContinuityTargetKind; id: string }>;
}

/**
 * Build the panel views for the requested targets. Absent rows are skipped, so
 * a stale page id simply yields no card instead of an error.
 */
export function loadVisualContinuityItems(
  db: MarkArtLandDb,
  input: LoadVisualContinuityInput,
): VisualContinuityItemView[] {
  const items: VisualContinuityItemView[] = [];
  for (const target of input.targets) {
    const item = loadOneItem(db, input.projectId, target);
    if (item) items.push(item);
  }
  return items;
}

function loadOneItem(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: VisualContinuityTargetKind; id: string },
): VisualContinuityItemView | null {
  if (target.kind === "asset" || target.kind === "derived_asset") {
    const loaded = assetClosureFacts(db, projectId, { kind: target.kind, id: target.id });
    if (!loaded) return null;
    const candidates = mediaCandidateFacts(db, {
      projectId,
      targetKind: target.kind,
      targetId: target.id,
    });
    const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
    if (effective) {
      effective.stale = staleFacts(
        resolveContinuityStaleness(db, {
          projectId,
          target: { kind: "media_candidate", candidateId: effective.candidateId },
        }),
      );
    }
    return projectVisualContinuityItem({
      targetKind: target.kind,
      targetId: target.id,
      label: loaded.label,
      closure: loaded.closure,
      candidates,
      blocked: blockedForTarget(db, projectId, target.kind, target.id, [
        target.kind === "asset" ? "asset_image_generation" : "derived_asset_generation",
      ]),
    });
  }

  if (target.kind === "storyboard") {
    const row = db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, target.id)))
      .get();
    if (!row) return null;
    const candidates = mediaCandidateFacts(db, {
      projectId,
      targetKind: "storyboard",
      targetId: target.id,
    });
    const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
    const staleTarget = effective
      ? ({ kind: "media_candidate", candidateId: effective.candidateId } as const)
      : ({ kind: "storyboard", storyboardId: target.id } as const);
    const stale = staleFacts(resolveContinuityStaleness(db, { projectId, target: staleTarget }));
    if (effective) effective.stale = stale;
    return projectVisualContinuityItem({
      targetKind: "storyboard",
      targetId: target.id,
      label: `${row.sceneNo}-${row.order + 1}`,
      closure: closureFactsFromCompiler(db, projectId, { kind: "storyboard", id: target.id }),
      candidates,
      blocked: blockedForTarget(db, projectId, "storyboard", target.id, [
        "storyboard_image_generation",
      ]),
    });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, target.id)))
    .get();
  if (!track) return null;
  const candidates = videoCandidateFacts(db, { projectId, trackId: target.id });
  for (const candidate of candidates) {
    if (candidate.candidateId === track.selectedCandidateId) candidate.selected = true;
  }
  const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
  const staleTarget = effective
    ? ({ kind: "video_candidate", candidateId: effective.candidateId } as const)
    : ({ kind: "video_track", videoTrackId: target.id } as const);
  const stale = staleFacts(resolveContinuityStaleness(db, { projectId, target: staleTarget }));
  if (effective) effective.stale = stale;
  return projectVisualContinuityItem({
    targetKind: "video_track",
    targetId: target.id,
    label: `#${track.order + 1}`,
    closure: closureFactsFromCompiler(db, projectId, { kind: "video_track", id: target.id }),
    candidates,
    blocked: blockedForTarget(db, projectId, "video_track", target.id, ["video_generation"]),
  });
}
