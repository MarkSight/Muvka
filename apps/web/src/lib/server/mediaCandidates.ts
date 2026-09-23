import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  dataRoot,
  derivedAssets,
  imageFlows,
  materializeForProvider,
  mediaCandidates,
  storyboards,
  videoCandidates,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import {
  CONTINUITY_QUALITY_EVIDENCE_VERSION,
  type ContinuityQualityEvaluation,
  type ContinuityQualityEvaluatorDependencies,
  type ContinuityQualitySubject,
  evaluateContinuityQuality,
} from "./continuityQualityEvaluator.js";
import {
  type DeliveryGateRunStatus,
  continuityGateSourceFingerprint,
  recordContinuityQualityEvaluation,
  resolveDeliveryGate,
} from "./dataObjects/deliveryGateCommands.js";
import { projectScopeIdForProject } from "./dataObjects/mediaVersionCommands.js";

/** Minimum db interface needed by internal helpers – compatible with both MarkArtLandDb and transaction clients. */
type MediaCandidatesDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;

export type TargetKind = "asset" | "derived_asset" | "storyboard" | "image_flow";
export type MediaKind = "image" | "audio" | "video";

/**
 * Version of the continuity selection policy bound into every gate
 * fingerprint. Bumping it invalidates old evidence instead of silently
 * reusing a decision made under different rules.
 */
export const CONTINUITY_SELECTION_POLICY_VERSION = "continuity-policy-v1";

/** Candidate tables the continuity gate can adjudicate. */
export type ContinuitySelectionCandidateKind = "media_candidate" | "video_candidate";

interface RecordMediaCandidateInput {
  projectId: string;
  targetKind: TargetKind;
  targetId: string;
  mediaKind: MediaKind;
  filePath: string | null;
  state: string;
  errorReason?: string | null;
  prompt?: string | null;
  model?: string | null;
  generationSnapshotRef?: string | null;
  inputFingerprint?: string | null;
  select?: boolean;
  createdAt?: number;
}

/**
 * Four-state outcome of the visual gate plus the two non-quality outcomes the
 * selection owner must keep separate from a pass: a human gate decision and
 * legacy rows that never carried continuity evidence.
 */
export type MediaCandidateGateStatus =
  | "pass"
  | "manual"
  | "warn"
  | "unavailable"
  | "fail"
  | "legacy_unverifiable";

export interface MediaCandidateManualProvenance {
  decision: "approve" | "reject";
  reviewerId: string;
  reason: string;
}

/**
 * Latest evidence the selection owner consulted for one candidate. `status` is
 * the effective gate state; `stale` marks a fingerprint that no longer matches
 * the candidate's current body/snapshot identity.
 */
export interface MediaCandidateGateEvidence {
  status: MediaCandidateGateStatus;
  stale: boolean;
  runId: string | null;
  runStatus: DeliveryGateRunStatus | null;
  sourceFingerprint: string | null;
  expectedFingerprint: string | null;
  manual: MediaCandidateManualProvenance | null;
  policyVersion: string;
  evidenceVersion: string;
}

export interface MediaCandidateSelectionConfirmation {
  /** Strict boolean — the string "true" is not a confirmation. */
  confirmed?: unknown;
  actor?: unknown;
  reason?: unknown;
}

export interface SelectMediaCandidateInput {
  projectId: string;
  candidateId: string;
  selectedAt?: number;
  /** Explicit human confirmation required for warn/unavailable gate evidence. */
  confirmation?: MediaCandidateSelectionConfirmation | null;
  /** Optimistic guard for replacing a canonical selection (D-010 replace_identity). */
  expectedSelectedCandidateId?: string | null;
}

export type MediaCandidateSelectionErrorCode =
  | "candidate_not_found"
  | "candidate_not_selectable"
  | "visual_gate_confirmation_required"
  | "candidate_visual_mismatch"
  | "selected_candidate_conflict";

export type MediaCandidateSelectionProvenance =
  | { kind: "gate_pass"; runId: string | null }
  | { kind: "manual_gate_decision"; runId: string | null; reviewerId: string; reason: string }
  | {
      kind: "confirmed_override";
      actor: string;
      reason: string;
      gateStatus: "warn" | "unavailable";
    }
  | { kind: "legacy_unverifiable" }
  | { kind: "already_selected"; gateStatus: MediaCandidateGateStatus };

export type MediaCandidateSelectionResult =
  | {
      candidate: typeof mediaCandidates.$inferSelect;
      gate: MediaCandidateGateEvidence;
      provenance: MediaCandidateSelectionProvenance;
    }
  | { error: MediaCandidateSelectionErrorCode; gate: MediaCandidateGateEvidence | null };

/**
 * Stable identity of the produced media bytes (D-013). Only local Data Root
 * files are verifiable; remote URLs and mutable/missing files fail closed.
 * Reads are synchronous to preserve the existing gate API and use bounded
 * memory so large video files are never loaded in full.
 */
export function mediaCandidateBodyHash(input: { filePath: string | null }): string | null {
  const reference = input.filePath?.trim();
  if (!reference) return null;
  if (/^(https?:|data:|blob:)/i.test(reference)) return null;
  let descriptor: number | null = null;
  try {
    const candidatePath = materializeForProvider(reference);
    if (/^(https?:|data:|blob:)/i.test(candidatePath) || !isAbsolute(candidatePath)) return null;
    const root = realpathSync(dataRoot());
    const actualPath = realpathSync(candidatePath);
    const rel = relative(root, actualPath);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    descriptor = openSync(actualPath, "r");
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0n;
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += BigInt(bytesRead);
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (
      total !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      return null;
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/**
 * Frozen-request identity of one candidate (D-013). A candidate is
 * continuity-managed when it carries a snapshot ref; the identity is derived
 * from BOTH stored values (the snapshot's canonical hash and the input
 * fingerprint) so that re-freezing either one invalidates earlier evidence
 * instead of silently reusing it. Image candidates store the canonical hash in
 * `inputFingerprint`, video candidates store the full request fingerprint, and
 * both kinds bind the same way.
 */
export function readMediaCandidateSnapshotHash(input: {
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
}): { snapshotHash: string | null; managed: boolean } {
  const ref = input.generationSnapshotRef?.trim() ?? "";
  const recorded = input.inputFingerprint?.trim() || null;
  if (!ref) return { snapshotHash: recorded, managed: false };
  let canonical = ref;
  try {
    const parsed: unknown = JSON.parse(ref);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).canonicalHash;
      if (typeof value === "string" && value.trim()) canonical = value.trim();
    }
  } catch {
    canonical = ref;
  }
  return {
    snapshotHash: createHash("sha256")
      .update(`${canonical}\u0000${recorded ?? ""}`, "utf8")
      .digest("hex"),
    managed: true,
  };
}

/** Evidence identity bound into one gate run: body hash + snapshot hash + policy/evidence version. */
export function mediaCandidateEvidenceFingerprint(input: {
  bodyHash: string;
  snapshotHash: string;
  policyVersion?: string;
  evidenceVersion?: string;
}): string {
  return continuityGateSourceFingerprint({
    candidateBodyHash: input.bodyHash,
    snapshotCanonicalHash: input.snapshotHash,
    policyVersion: input.policyVersion ?? CONTINUITY_SELECTION_POLICY_VERSION,
    evidenceVersion: input.evidenceVersion ?? CONTINUITY_QUALITY_EVIDENCE_VERSION,
  });
}

export interface ResolveMediaCandidateGateInput {
  projectId: string;
  candidateKind: ContinuitySelectionCandidateKind;
  candidateId: string;
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  legacyErrorReason?: string | null;
}

const EMPTY_GATE: MediaCandidateGateEvidence = {
  status: "unavailable",
  stale: false,
  runId: null,
  runStatus: null,
  sourceFingerprint: null,
  expectedFingerprint: null,
  manual: null,
  policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
  evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
};

function unresolvedGate(
  status: MediaCandidateGateStatus,
  extra: Partial<MediaCandidateGateEvidence> = {},
): MediaCandidateGateEvidence {
  return { ...EMPTY_GATE, status, ...extra };
}

function readManualProvenance(
  run: { manualDecision: Record<string, unknown> | null } | null,
): MediaCandidateManualProvenance | null {
  const decision = run?.manualDecision;
  if (!decision) return null;
  const reviewerId = typeof decision.reviewerId === "string" ? decision.reviewerId : "";
  const reason = typeof decision.reason === "string" ? decision.reason : "";
  if (!reviewerId || !reason) return null;
  if (decision.decision !== "approve" && decision.decision !== "reject") return null;
  return { decision: decision.decision, reviewerId, reason };
}

/**
 * Read the latest matching gate run for one candidate's frozen body/snapshot
 * identity. A missing run, a fingerprint that moved on, or a run that is still
 * pending is NOT a pass and is reported as `unavailable`; `warn` is the
 * evaluator's own "unchecked but evidenced" state. Legacy rows without any
 * snapshot are reported as `legacy_unverifiable` and never as a pass.
 */
export function resolveMediaCandidateGateEvidence(
  db: MarkArtLandDb,
  input: ResolveMediaCandidateGateInput,
): MediaCandidateGateEvidence {
  const { snapshotHash, managed } = readMediaCandidateSnapshotHash(input);
  const policyVersion = CONTINUITY_SELECTION_POLICY_VERSION;
  const evidenceVersion = CONTINUITY_QUALITY_EVIDENCE_VERSION;
  if (!managed) {
    return unresolvedGate("legacy_unverifiable", { policyVersion, evidenceVersion });
  }
  const bodyHash = mediaCandidateBodyHash(input);
  if (!bodyHash || !snapshotHash) {
    return unresolvedGate("unavailable", {
      policyVersion,
      evidenceVersion,
    });
  }
  const expectedFingerprint = mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash });
  const resolved = resolveDeliveryGate(
    db,
    {
      projectId: input.projectId,
      actor: "system",
      source: "task",
      operationId: `gate-consult:${input.candidateKind}:${input.candidateId}`,
    },
    {
      candidateKind: input.candidateKind,
      candidateId: input.candidateId,
      policyVersion,
      sourceFingerprint: expectedFingerprint,
      legacyErrorReason: input.legacyErrorReason ?? null,
    },
  );
  if (!resolved.ok) {
    // A gate lookup that cannot be completed is never a pass.
    return unresolvedGate("unavailable", { expectedFingerprint, policyVersion, evidenceVersion });
  }
  const resolution = resolved.value;
  if (resolution.applicability === "stale") {
    return unresolvedGate("unavailable", {
      stale: true,
      runId: resolution.run.id,
      runStatus: "stale",
      sourceFingerprint: resolution.run.sourceFingerprint,
      expectedFingerprint,
      policyVersion,
      evidenceVersion,
    });
  }
  if (resolution.applicability !== "current") {
    return unresolvedGate("unavailable", { expectedFingerprint, policyVersion, evidenceVersion });
  }
  const base: MediaCandidateGateEvidence = {
    status: "unavailable",
    stale: false,
    runId: resolution.run.id,
    runStatus: resolution.status,
    sourceFingerprint: resolution.run.sourceFingerprint,
    expectedFingerprint,
    manual: null,
    policyVersion,
    evidenceVersion,
  };
  const manual = readManualProvenance(resolution.run);
  if (resolution.status === "pass") return { ...base, status: "pass" };
  if (resolution.status === "manual") {
    if (manual?.decision === "approve") return { ...base, status: "manual", manual };
    return { ...base, status: "unavailable", manual };
  }
  if (resolution.status === "fail") {
    return { ...base, status: "fail", manual };
  }
  if (resolution.status === "pending") return { ...base, status: "unavailable" };
  // `unchecked` carries both the evaluator's warn and its unavailable state; the
  // availability placeholder T029 writes is the discriminator.
  const unavailable = resolution.results.some(
    (result) => result.checkId === "continuity:availability",
  );
  return { ...base, status: unavailable ? "unavailable" : "warn" };
}

function gateAllowsSelection(gate: MediaCandidateGateEvidence): boolean {
  if (gate.stale) return false;
  return (
    gate.status === "pass" || gate.status === "manual" || gate.status === "legacy_unverifiable"
  );
}

function readConfirmation(
  confirmation: MediaCandidateSelectionConfirmation | null | undefined,
): { actor: string; reason: string } | null {
  if (!confirmation) return null;
  if (confirmation.confirmed !== true) return null;
  const actor = typeof confirmation.actor === "string" ? confirmation.actor.trim() : "";
  const reason = typeof confirmation.reason === "string" ? confirmation.reason.trim() : "";
  if (!actor || !reason) return null;
  return { actor, reason };
}

export function selectMediaCandidate(
  db: MarkArtLandDb,
  input: SelectMediaCandidateInput,
): MediaCandidateSelectionResult {
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, input.candidateId),
        eq(mediaCandidates.projectId, input.projectId),
      ),
    )
    .get();
  if (!candidate) return { error: "candidate_not_found", gate: null };
  if (candidate.state !== "succeeded" || !candidate.filePath) {
    return { error: "candidate_not_selectable", gate: null };
  }
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId: input.projectId,
    candidateKind: "media_candidate",
    candidateId: candidate.id,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
    legacyErrorReason: candidate.errorReason,
  });

  if (input.expectedSelectedCandidateId !== undefined) {
    const current = selectedCandidateIdForTarget(db, candidate);
    if (current !== (input.expectedSelectedCandidateId ?? null)) {
      return { error: "selected_candidate_conflict", gate };
    }
  }

  if (candidate.selected) {
    // Idempotent repeat: an already-current candidate never errors, and a
    // repeat must not re-decide anything.
    return { candidate, gate, provenance: { kind: "already_selected", gateStatus: gate.status } };
  }
  if (gate.status === "fail") return { error: "candidate_visual_mismatch", gate };
  let provenance: MediaCandidateSelectionProvenance;
  if (gate.status === "pass") {
    provenance = { kind: "gate_pass", runId: gate.runId };
  } else if (gate.status === "manual" && gate.manual?.decision === "approve") {
    provenance = {
      kind: "manual_gate_decision",
      runId: gate.runId,
      reviewerId: gate.manual.reviewerId,
      reason: gate.manual.reason,
    };
  } else if (gate.status === "legacy_unverifiable" && gate.runId === null && !gate.stale) {
    provenance = { kind: "legacy_unverifiable" };
  } else {
    const confirmation = readConfirmation(input.confirmation);
    if (!confirmation) return { error: "visual_gate_confirmation_required", gate };
    provenance = {
      kind: "confirmed_override",
      actor: confirmation.actor,
      reason: confirmation.reason,
      gateStatus: gate.status === "warn" ? "warn" : "unavailable",
    };
  }

  const selectedAt = input.selectedAt ?? now();
  db.transaction((tx) => {
    deselectTargetCandidates(tx, candidate);
    tx.update(mediaCandidates)
      .set({ selected: true, selectedAt })
      .where(eq(mediaCandidates.id, candidate.id))
      .run();
    applySelectedMediaPath(tx, { ...candidate, selected: true, selectedAt });
  });
  return { candidate: { ...candidate, selected: true, selectedAt }, gate, provenance };
}

function selectedCandidateIdForTarget(
  db: MarkArtLandDb,
  candidate: { projectId: string; targetKind: string; targetId: string; mediaKind: string },
): string | null {
  const row = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, candidate.projectId),
        eq(mediaCandidates.targetKind, candidate.targetKind),
        eq(mediaCandidates.targetId, candidate.targetId),
        eq(mediaCandidates.mediaKind, candidate.mediaKind),
        eq(mediaCandidates.selected, true),
      ),
    )
    .orderBy(desc(mediaCandidates.selectedAt))
    .get();
  return row?.id ?? null;
}

export interface RecordedMediaCandidateSelection {
  /** The caller asked for `select: true`. */
  requested: boolean;
  /** Whether the row ended up selected after the gate consult. */
  selected: boolean;
  gate: MediaCandidateGateEvidence | null;
  error: MediaCandidateSelectionErrorCode | null;
}

/**
 * Record one produced candidate. A caller-requested `select: true` is only a
 * request: for continuity-managed candidates (those carrying
 * `generationSnapshotRef`) the gate is consulted first and a non-passing
 * candidate is stored unselected instead of being silently promoted.
 */
export function recordMediaCandidate(db: MarkArtLandDb, input: RecordMediaCandidateInput) {
  const timestamp = input.createdAt ?? now();
  // D-022: every new write derives the scope projection from the owning
  // project's creation scope; the legacy projectId column stays compatible.
  const scopeId = projectScopeIdForProject(db, input.projectId);
  const managed = Boolean(input.generationSnapshotRef?.trim());
  const requested = input.select === true;
  const row = {
    id: newId("mcd"),
    projectId: input.projectId,
    scopeId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    mediaKind: input.mediaKind,
    filePath: input.filePath,
    state: input.state,
    errorReason: input.errorReason ?? null,
    prompt: input.prompt ?? null,
    model: input.model ?? null,
    generationSnapshotRef: input.generationSnapshotRef ?? null,
    inputFingerprint: input.inputFingerprint ?? null,
    selected: requested && !managed,
    createdAt: timestamp,
    selectedAt: requested && !managed ? timestamp : null,
  };
  db.transaction((tx) => {
    if (row.selected) deselectTargetCandidates(tx, row);
    tx.insert(mediaCandidates).values(row).run();
    if (row.selected && row.filePath) applySelectedMediaPath(tx, row);
  });
  const selection: RecordedMediaCandidateSelection = {
    requested,
    selected: row.selected,
    gate: null,
    error: null,
  };
  if (!requested || !managed || row.state !== "succeeded" || !row.filePath) {
    return { ...row, selection };
  }
  const selected = selectMediaCandidate(db, { projectId: input.projectId, candidateId: row.id });
  if ("candidate" in selected) {
    selection.selected = true;
    selection.gate = selected.gate;
    return { ...row, selected: true, selectedAt: selected.candidate.selectedAt, selection };
  }
  selection.selected = false;
  selection.gate = selected.gate;
  selection.error = selected.error;
  return { ...row, selection };
}

/**
 * Backfill one canonical media path. Continuity-managed candidates are skipped:
 * their selection must go through the gate, so the maintenance pass never
 * promotes an unverified row by itself.
 */
export function ensureMediaCandidatesBackfilled(db: MarkArtLandDb): void {
  for (const row of db.select().from(assets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(derivedAssets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "derived_asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.createdAt,
      });
    }
  }
  for (const row of db.select().from(storyboards).all()) {
    if (row.imagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.imagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
    if (row.audioPath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "audio",
        filePath: row.audioPath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(imageFlows).all()) {
    if (row.resultImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "image_flow",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.resultImagePath,
        createdAt: row.createdAt,
      });
    }
  }
}

function backfillSelectedCandidate(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    targetKind: TargetKind;
    targetId: string;
    mediaKind: MediaKind;
    filePath: string;
    createdAt: number;
  },
): void {
  const selected = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.selected, true),
      ),
    )
    .get();
  if (selected) return;

  const existing = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.filePath, input.filePath),
      ),
    )
    .get();
  const timestamp = input.createdAt || now();
  if (existing) {
    // Only legacy rows (no continuity evidence) may be promoted by maintenance.
    if (readMediaCandidateSnapshotHash(existing).managed) return;
    db.transaction((tx) => {
      deselectTargetCandidates(tx, input);
      tx.update(mediaCandidates)
        .set({ selected: true, selectedAt: timestamp })
        .where(eq(mediaCandidates.id, existing.id))
        .run();
    });
    return;
  }

  recordMediaCandidate(db, {
    ...input,
    state: "succeeded",
    select: true,
    createdAt: timestamp,
  });
}

/* ── post-generation continuity assessment (T028 evaluator + T029 gate) ── */

export interface AssessGeneratedCandidateInput {
  projectId: string;
  candidateKind: ContinuitySelectionCandidateKind;
  candidateId: string;
  mediaKind: "image" | "video";
  mediaPath: string;
  durationSec?: number;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  subjects: readonly ContinuityQualitySubject[];
  visionModelId?: string | null;
  policyVersion?: string;
}

export interface AssessedGeneratedCandidate {
  evaluation: ContinuityQualityEvaluation;
  gate: MediaCandidateGateEvidence;
  /** True when the gate itself permits selection without a human confirmation. */
  selectable: boolean;
  /** False when the evidence could not be bound/persisted; the gate stays unavailable. */
  persisted: boolean;
}

function readGateRowFacts(
  db: MarkArtLandDb,
  input: Pick<AssessGeneratedCandidateInput, "projectId" | "candidateKind" | "candidateId">,
): {
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  errorReason: string | null;
} | null {
  if (input.candidateKind === "media_candidate") {
    const row = db
      .select({
        filePath: mediaCandidates.filePath,
        generationSnapshotRef: mediaCandidates.generationSnapshotRef,
        inputFingerprint: mediaCandidates.inputFingerprint,
        errorReason: mediaCandidates.errorReason,
      })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.id, input.candidateId),
        ),
      )
      .get();
    return row ?? null;
  }
  const row = db
    .select({
      filePath: videoCandidates.filePath,
      generationSnapshotRef: videoCandidates.generationSnapshotRef,
      inputFingerprint: videoCandidates.inputFingerprint,
      errorReason: videoCandidates.errorReason,
    })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, input.projectId),
        eq(videoCandidates.id, input.candidateId),
      ),
    )
    .get();
  return row ?? null;
}

/**
 * Evaluate one freshly generated candidate and persist the evidence through
 * the delivery gate. Generation success is not selection: this function only
 * produces evidence, and the caller selects per the returned `selectable`.
 */
export async function assessGeneratedCandidateContinuity(
  db: MarkArtLandDb,
  input: AssessGeneratedCandidateInput,
  dependencies: ContinuityQualityEvaluatorDependencies = {},
): Promise<AssessedGeneratedCandidate> {
  const facts = readGateRowFacts(db, input);
  const policyVersion = input.policyVersion ?? CONTINUITY_SELECTION_POLICY_VERSION;
  const emptyEvaluation: ContinuityQualityEvaluation = {
    status: "unavailable",
    candidateId: input.candidateId,
    candidateHash: mediaCandidateBodyHash({ filePath: input.mediaPath }) ?? "unhashed_candidate",
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: input.visionModelId ?? null,
    visionPromptVersion: "continuity-vision-v1",
    frameTimestampsMs: [],
    checks: [],
    calls: { ffmpeg: 0, vision: 0 },
    reasonCode: "required_subjects_missing",
  };
  if (!facts) {
    return {
      evaluation: emptyEvaluation,
      gate: unresolvedGate("unavailable"),
      selectable: false,
      persisted: false,
    };
  }
  const bodyHash = mediaCandidateBodyHash({ filePath: facts.filePath });
  const { snapshotHash } = readMediaCandidateSnapshotHash(facts);
  const evaluation = await evaluateContinuityQuality(
    {
      candidateId: input.candidateId,
      candidateHash: bodyHash ?? "unhashed_candidate",
      mediaKind: input.mediaKind,
      mediaPath: input.mediaPath,
      ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
      subjects: input.subjects,
      ...(input.visionModelId ? { visionModelId: input.visionModelId } : {}),
    },
    dependencies,
  );
  if (!bodyHash || !snapshotHash) {
    return {
      evaluation,
      gate: unresolvedGate("unavailable", { policyVersion }),
      selectable: false,
      persisted: false,
    };
  }
  const recorded = recordContinuityQualityEvaluation(
    db,
    {
      projectId: input.projectId,
      actor: "worker",
      source: "task",
      operationId: `continuity-quality:${input.candidateId}`,
    },
    {
      candidateKind: input.candidateKind,
      candidateBodyHash: bodyHash,
      snapshotCanonicalHash: snapshotHash,
      policyVersion,
      evaluation,
    },
  );
  if (!recorded.ok) {
    return {
      evaluation,
      gate: unresolvedGate("unavailable", { policyVersion }),
      selectable: false,
      persisted: false,
    };
  }
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId: input.projectId,
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    ...facts,
  });
  return { evaluation, gate, selectable: gateAllowsSelection(gate), persisted: true };
}

function deselectTargetCandidates(
  db: MediaCandidatesDb,
  target: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
  },
): void {
  db.update(mediaCandidates)
    .set({ selected: false })
    .where(
      and(
        eq(mediaCandidates.projectId, target.projectId),
        eq(mediaCandidates.targetKind, target.targetKind),
        eq(mediaCandidates.targetId, target.targetId),
        eq(mediaCandidates.mediaKind, target.mediaKind),
      ),
    )
    .run();
}

function applySelectedMediaPath(
  db: MediaCandidatesDb,
  candidate: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
    filePath: string | null;
    selected?: boolean;
    selectedAt?: number | null;
  },
): void {
  const filePath = candidate.filePath;
  if (!filePath) return;
  if (candidate.targetKind === "asset" && candidate.mediaKind === "image") {
    db.update(assets)
      .set({ generatedImagePath: filePath, updatedAt: now() })
      .where(and(eq(assets.id, candidate.targetId), eq(assets.projectId, candidate.projectId)))
      .run();
  } else if (candidate.targetKind === "derived_asset" && candidate.mediaKind === "image") {
    db.update(derivedAssets)
      .set({ generatedImagePath: filePath })
      .where(
        and(
          eq(derivedAssets.id, candidate.targetId),
          eq(derivedAssets.projectId, candidate.projectId),
        ),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "image") {
    db.update(storyboards)
      .set({ imagePath: filePath, needsImageGeneration: false, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "audio") {
    db.update(storyboards)
      .set({ audioPath: filePath, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "image_flow" && candidate.mediaKind === "image") {
    db.update(imageFlows)
      .set({ resultImagePath: filePath })
      .where(
        and(eq(imageFlows.id, candidate.targetId), eq(imageFlows.projectId, candidate.projectId)),
      )
      .run();
  }
}
