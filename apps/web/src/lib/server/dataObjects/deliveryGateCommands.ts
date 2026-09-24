import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MarkArtLandDb,
  deliveryGateResults,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  videoCandidates,
} from "@markartland/db";
import type { QualityEvidence } from "@markartland/shared";
import { canonicalJsonStringify, newId, now } from "@markartland/shared";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { ContinuityQualityEvaluation } from "../continuityQualityEvaluator";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

export const DELIVERY_GATE_RUN_STATUSES = [
  "pending",
  "pass",
  "manual",
  "fail",
  "stale",
  "unchecked",
] as const;

export const DELIVERY_GATE_CHECK_SOURCES = [
  "completeness",
  "spec",
  "visual",
  "manual",
  "quality_evidence",
] as const;

export const DELIVERY_GATE_CHECK_STATUSES = ["pass", "fail", "manual", "unchecked"] as const;

export type DeliveryGateRunStatus = (typeof DELIVERY_GATE_RUN_STATUSES)[number];
export type DeliveryGateCheckSource = (typeof DELIVERY_GATE_CHECK_SOURCES)[number];
export type DeliveryGateCheckStatus = (typeof DELIVERY_GATE_CHECK_STATUSES)[number];
export type DeliveryGateRun = typeof deliveryGateRuns.$inferSelect;
export type DeliveryGateResult = typeof deliveryGateResults.$inferSelect;

export interface DeliveryGateIdentity {
  candidateKind: string;
  candidateId: string;
}

export interface DeliveryGateApplicability extends DeliveryGateIdentity {
  policyVersion: string;
  sourceFingerprint: string;
}

export interface CreateDeliveryGateRunInput extends DeliveryGateApplicability {}

export interface RecordDeliveryGateResultInput {
  checkSource: DeliveryGateCheckSource;
  checkId: string;
  status: DeliveryGateCheckStatus;
  ruleSource: string;
  expected?: unknown;
  actual?: unknown;
  detail?: string;
}

export interface ManualDeliveryGateDecisionInput {
  decision: "approve" | "reject";
  reviewerId: string;
  reason: string;
  checkId?: string;
}

export type ContinuityGateCandidateKind = "media_candidate" | "video_candidate";

export interface RecordContinuityQualityEvaluationInput {
  candidateKind: ContinuityGateCandidateKind;
  candidateBodyHash: string;
  snapshotCanonicalHash: string;
  policyVersion: string;
  evaluation: ContinuityQualityEvaluation;
}

export interface LegacyDeliveryGateEvidence {
  readonly gate: "pass" | "manual" | "fail";
  readonly raw: Readonly<Record<string, unknown>>;
}

export type DeliveryGateResolution =
  | {
      applicability: "current";
      status: DeliveryGateRunStatus;
      run: DeliveryGateRun;
      results: DeliveryGateResult[];
    }
  | {
      applicability: "stale";
      status: "stale";
      run: DeliveryGateRun;
      results: DeliveryGateResult[];
    }
  | {
      applicability: "legacy_unchecked";
      status: "unchecked";
      legacyEvidence: LegacyDeliveryGateEvidence;
    }
  | { applicability: "unchecked"; status: "unchecked" };

const TERMINAL_RUN_STATUSES = new Set<DeliveryGateRunStatus>([
  "pass",
  "manual",
  "fail",
  "unchecked",
]);

function requiredText(value: string | undefined, label: string): string | DomainFailure {
  const normalized = value?.trim();
  return normalized || domainFailure("invalid_input", `${label} is required`);
}

function projectIdFrom(context: OperationContext): string | DomainFailure {
  return requiredText(context.projectId, "projectId");
}

function isFailure(value: string | DomainFailure): value is DomainFailure {
  return typeof value !== "string";
}

function projectExists(db: MarkArtLandDb | DbTransaction, projectId: string): boolean {
  return Boolean(
    db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get(),
  );
}

function isRunStatus(value: unknown): value is DeliveryGateRunStatus {
  return DELIVERY_GATE_RUN_STATUSES.includes(value as DeliveryGateRunStatus);
}

function isCheckSource(value: unknown): value is DeliveryGateCheckSource {
  return DELIVERY_GATE_CHECK_SOURCES.includes(value as DeliveryGateCheckSource);
}

function isCheckStatus(value: unknown): value is DeliveryGateCheckStatus {
  return DELIVERY_GATE_CHECK_STATUSES.includes(value as DeliveryGateCheckStatus);
}

function isJsonCompatible(value: unknown): boolean {
  if (value === undefined) return true;
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

function ownedRun(db: MarkArtLandDb | DbTransaction, projectId: string, gateRunId: string) {
  return db
    .select()
    .from(deliveryGateRuns)
    .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, gateRunId)))
    .get();
}

function validateApplicability(
  input: DeliveryGateApplicability,
): DomainResult<DeliveryGateApplicability> {
  const candidateKind = requiredText(input.candidateKind, "candidateKind");
  if (isFailure(candidateKind)) return candidateKind;
  const candidateId = requiredText(input.candidateId, "candidateId");
  if (isFailure(candidateId)) return candidateId;
  const policyVersion = requiredText(input.policyVersion, "policyVersion");
  if (isFailure(policyVersion)) return policyVersion;
  const sourceFingerprint = requiredText(input.sourceFingerprint, "sourceFingerprint");
  if (isFailure(sourceFingerprint)) return sourceFingerprint;
  return domainSuccess({ candidateKind, candidateId, policyVersion, sourceFingerprint });
}

function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
    );
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) => key === rightKeys[index] && sameJson(leftRecord[key], rightRecord[key]),
    )
  );
}

function resultMatches(
  existing: DeliveryGateResult,
  input: RecordDeliveryGateResultInput,
): boolean {
  return (
    existing.status === input.status &&
    existing.ruleSource === input.ruleSource.trim() &&
    existing.detail === (input.detail?.trim() ?? "") &&
    sameJson(existing.expected, input.expected ?? null) &&
    sameJson(existing.actual, input.actual ?? null)
  );
}

/**
 * Creates one run per stable candidate/policy/source fingerprint. Concurrent repeats converge on
 * the unique row. Applicability queries derive staleness from the caller's current policy/source,
 * preserving the historical outcome instead of overwriting it.
 */
export function createOrReuseDeliveryGateRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CreateDeliveryGateRunInput,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const parsed = validateApplicability(input);
  if (!parsed.ok) return parsed;

  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    const timestamp = now();
    const row: typeof deliveryGateRuns.$inferInsert = {
      id: newId("dgr"),
      projectId,
      ...parsed.value,
      status: "pending",
      manualDecision: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    };
    transactionalDb.insert(deliveryGateRuns).values(row).onConflictDoNothing().run();
    const stored = transactionalDb
      .select()
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, projectId),
          eq(deliveryGateRuns.candidateKind, parsed.value.candidateKind),
          eq(deliveryGateRuns.candidateId, parsed.value.candidateId),
          eq(deliveryGateRuns.policyVersion, parsed.value.policyVersion),
          eq(deliveryGateRuns.sourceFingerprint, parsed.value.sourceFingerprint),
        ),
      )
      .get();
    if (!stored) return domainFailure("operation_failed", "Delivery gate run was not persisted");
    return domainSuccess(stored, [], { reused: stored.id !== row.id });
  });
}

/** Named check rows are immutable and idempotent by run/source/id. */
export function recordDeliveryGateResult(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
  input: RecordDeliveryGateResultInput,
): DomainResult<DeliveryGateResult> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const checkId = requiredText(input.checkId, "checkId");
  if (isFailure(checkId)) return checkId;
  const ruleSource = requiredText(input.ruleSource, "ruleSource");
  if (isFailure(ruleSource)) return ruleSource;
  if (!isCheckSource(input.checkSource)) {
    return domainFailure("invalid_input", "checkSource is not a supported delivery gate source");
  }
  if (!isCheckStatus(input.status)) {
    return domainFailure("invalid_input", "status is not a supported delivery gate check status");
  }
  if (!isJsonCompatible(input.expected) || !isJsonCompatible(input.actual)) {
    return domainFailure("invalid_input", "expected and actual must be JSON-compatible");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot accept new checks",
    );
  }

  const normalized = { ...input, checkId, ruleSource, detail: input.detail?.trim() ?? "" };
  const existing = db
    .select()
    .from(deliveryGateResults)
    .where(
      and(
        eq(deliveryGateResults.gateRunId, runId),
        eq(deliveryGateResults.checkSource, input.checkSource),
        eq(deliveryGateResults.checkId, checkId),
      ),
    )
    .get();
  if (existing) {
    return resultMatches(existing, normalized)
      ? domainSuccess(existing, [], { reused: true })
      : domainFailure("already_exists", "Named delivery gate check already has different evidence");
  }

  const row: typeof deliveryGateResults.$inferInsert = {
    id: newId("dgc"),
    projectId,
    gateRunId: runId,
    checkSource: input.checkSource,
    checkId,
    status: input.status,
    ruleSource,
    expected: input.expected ?? null,
    actual: input.actual ?? null,
    detail: normalized.detail,
    createdAt: now(),
  };
  db.insert(deliveryGateResults).values(row).onConflictDoNothing().run();
  const stored = db
    .select()
    .from(deliveryGateResults)
    .where(
      and(
        eq(deliveryGateResults.gateRunId, runId),
        eq(deliveryGateResults.checkSource, input.checkSource),
        eq(deliveryGateResults.checkId, checkId),
      ),
    )
    .get();
  if (!stored) return domainFailure("operation_failed", "Delivery gate result was not persisted");
  if (!resultMatches(stored, normalized)) {
    return domainFailure(
      "already_exists",
      "Named delivery gate check was concurrently recorded differently",
    );
  }
  return domainSuccess(stored, [], { reused: stored.id !== row.id });
}

export function setDeliveryGateRunStatus(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
  status: DeliveryGateRunStatus,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  if (!isRunStatus(status) || status === "manual") {
    return domainFailure("invalid_input", "status must be a non-manual delivery gate run status");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === status) return domainSuccess(run, [], { reused: true });
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "Delivery gate run status transition is not allowed",
    );
  }
  if (status === "pending" && run.status !== "unchecked") {
    return domainFailure("invalid_transition", "Only an unchecked run can be retried as pending");
  }
  if (status === "pass") {
    const checks = listDeliveryGateResults(db, context, runId);
    if (!checks.ok) return checks;
    if (checks.value.length === 0 || checks.value.some((check) => check.status !== "pass")) {
      return domainFailure(
        "invalid_transition",
        "A delivery gate run cannot pass with missing or non-passing named checks",
      );
    }
  } else if (status === "fail" || status === "unchecked") {
    const checks = listDeliveryGateResults(db, context, runId);
    if (!checks.ok) return checks;
    const hasEvidence = checks.value.some((check) =>
      status === "fail"
        ? check.status === "fail"
        : check.status === "unchecked" || check.status === "manual",
    );
    if (!hasEvidence) {
      return domainFailure(
        "invalid_transition",
        `A delivery gate run cannot become ${status} without a matching named check`,
      );
    }
  }
  const timestamp = now();
  db.update(deliveryGateRuns)
    .set({
      status,
      updatedAt: timestamp,
      completedAt:
        status === "stale" ? run.completedAt : TERMINAL_RUN_STATUSES.has(status) ? timestamp : null,
    })
    .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, runId)))
    .run();
  const updated = ownedRun(db, projectId, runId);
  return updated
    ? domainSuccess(updated)
    : domainFailure("operation_failed", "Delivery gate run status was not persisted");
}

/** Manual approval is explicit evidence and remains distinct from an automatic pass. */
export function recordManualDeliveryGateDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  gateRunId: string,
  input: ManualDeliveryGateDecisionInput,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (context.actor !== "user") {
    return domainFailure("invalid_input", "A manual delivery gate decision requires a user actor");
  }
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const reviewerId = requiredText(input.reviewerId, "reviewerId");
  if (isFailure(reviewerId)) return reviewerId;
  const reason = requiredText(input.reason, "reason");
  if (isFailure(reason)) return reason;
  if (input.decision !== "approve" && input.decision !== "reject") {
    return domainFailure("invalid_input", "decision must be approve or reject");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot be manually decided",
    );
  }
  if (run.manualDecision) {
    const same =
      run.manualDecision.decision === input.decision &&
      run.manualDecision.reviewerId === reviewerId &&
      run.manualDecision.reason === reason;
    return same
      ? domainSuccess(run, [], { reused: true })
      : domainFailure(
          "already_exists",
          "Delivery gate run already has a different manual decision",
        );
  }
  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    const timestamp = now();
    const manualDecision = { decision: input.decision, reviewerId, reason, decidedAt: timestamp };
    const result = recordDeliveryGateResult(transactionalDb, context, runId, {
      checkSource: "manual",
      checkId: input.checkId?.trim() || "manual-decision",
      status: input.decision === "approve" ? "manual" : "fail",
      ruleSource: "manual-review",
      actual: manualDecision,
      detail: reason,
    });
    if (!result.ok) return result;
    transactionalDb
      .update(deliveryGateRuns)
      .set({
        status: input.decision === "approve" ? "manual" : "fail",
        manualDecision,
        updatedAt: timestamp,
        completedAt: timestamp,
      })
      .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, runId)))
      .run();
    const updated = ownedRun(transactionalDb, projectId, runId);
    return updated
      ? domainSuccess(updated)
      : domainFailure("operation_failed", "Manual delivery gate decision was not persisted");
  });
}

export function listDeliveryGateResults(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
): DomainResult<DeliveryGateResult[]> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  if (!ownedRun(db, projectId, runId))
    return domainFailure("not_found", "Delivery gate run not found");
  return domainSuccess(
    db
      .select()
      .from(deliveryGateResults)
      .where(
        and(eq(deliveryGateResults.projectId, projectId), eq(deliveryGateResults.gateRunId, runId)),
      )
      // Ties within one millisecond keep insertion order (rowid): the random
      // `id` used to shuffle checks written in the same evaluation.
      .orderBy(asc(deliveryGateResults.createdAt), asc(sql`rowid`))
      .all(),
  );
}

/** Lists persisted project evidence for a read-only delivery adapter; it never infers a pass. */
export function listDeliveryGateRuns(
  db: MarkArtLandDb,
  context: OperationContext,
): DomainResult<DeliveryGateRun[]> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  return domainSuccess(
    db
      .select()
      .from(deliveryGateRuns)
      .where(eq(deliveryGateRuns.projectId, projectId))
      .orderBy(desc(deliveryGateRuns.updatedAt), desc(deliveryGateRuns.id))
      .all(),
  );
}

export function readLegacyDeliveryGateEvidence(
  errorReason: string | null | undefined,
): LegacyDeliveryGateEvidence | null {
  if (!errorReason) return null;
  try {
    const parsed: unknown = JSON.parse(errorReason);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    if (raw.gate !== "pass" && raw.gate !== "manual" && raw.gate !== "fail") return null;
    return { gate: raw.gate, raw };
  } catch {
    return null;
  }
}

/** New rows are first-hit. Mismatched policy/source is stale; legacy JSON is always unchecked. */
export function resolveDeliveryGate(
  db: MarkArtLandDb,
  context: OperationContext,
  input: DeliveryGateApplicability & { legacyErrorReason?: string | null },
): DomainResult<DeliveryGateResolution> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const parsed = validateApplicability(input);
  if (!parsed.ok) return parsed;
  const runs = db
    .select()
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.candidateKind, parsed.value.candidateKind),
        eq(deliveryGateRuns.candidateId, parsed.value.candidateId),
      ),
    )
    .orderBy(desc(deliveryGateRuns.createdAt), desc(deliveryGateRuns.id))
    .all();
  const current = runs.find(
    (run) =>
      run.policyVersion === parsed.value.policyVersion &&
      run.sourceFingerprint === parsed.value.sourceFingerprint,
  );
  if (current) {
    const results = listDeliveryGateResults(db, context, current.id);
    if (!results.ok) return results;
    const currentStatus = isRunStatus(current.status) ? current.status : "unchecked";
    if (currentStatus === "stale") {
      return domainSuccess({
        applicability: "stale",
        status: "stale",
        run: current,
        results: results.value,
      });
    }
    return domainSuccess({
      applicability: "current",
      status: currentStatus,
      run: current,
      results: results.value,
    });
  }
  const latest = runs[0];
  if (latest) {
    const results = listDeliveryGateResults(db, context, latest.id);
    if (!results.ok) return results;
    return domainSuccess({
      applicability: "stale",
      status: "stale",
      run: latest,
      results: results.value,
    });
  }
  const legacyEvidence = readLegacyDeliveryGateEvidence(input.legacyErrorReason);
  return domainSuccess(
    legacyEvidence
      ? { applicability: "legacy_unchecked", status: "unchecked", legacyEvidence }
      : { applicability: "unchecked", status: "unchecked" },
  );
}

export function continuityGateSourceFingerprint(input: {
  candidateBodyHash: string;
  snapshotCanonicalHash: string;
  policyVersion: string;
  evidenceVersion: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJsonStringify({
        candidateBodyHash: input.candidateBodyHash,
        snapshotCanonicalHash: input.snapshotCanonicalHash,
        policyVersion: input.policyVersion,
        evidenceVersion: input.evidenceVersion,
      }),
      "utf8",
    )
    .digest("hex");
}

function candidateOwnedByProject(
  db: MarkArtLandDb,
  projectId: string,
  kind: ContinuityGateCandidateKind,
  candidateId: string,
): boolean {
  if (kind === "media_candidate") {
    return Boolean(
      db
        .select({ id: mediaCandidates.id })
        .from(mediaCandidates)
        .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
        .get(),
    );
  }
  return Boolean(
    db
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
      .get(),
  );
}

function continuityCheckStatus(status: "pass" | "warn" | "fail"): DeliveryGateCheckStatus {
  return status === "warn" ? "unchecked" : status;
}

/**
 * Persist T028 continuity evidence under namespaced visual checks. The source
 * fingerprint binds immutable candidate bytes, frozen request snapshot and
 * policy version; a new body/snapshot therefore creates a distinct run and can
 * never reuse old evidence. Existing manual decisions remain authoritative.
 */
export function recordContinuityQualityEvaluation(
  db: MarkArtLandDb,
  context: OperationContext,
  input: RecordContinuityQualityEvaluationInput,
): DomainResult<{
  run: DeliveryGateRun;
  results: DeliveryGateResult[];
  sourceFingerprint: string;
}> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const candidateBodyHash = requiredText(input.candidateBodyHash, "candidateBodyHash");
  if (isFailure(candidateBodyHash)) return candidateBodyHash;
  const snapshotCanonicalHash = requiredText(input.snapshotCanonicalHash, "snapshotCanonicalHash");
  if (isFailure(snapshotCanonicalHash)) return snapshotCanonicalHash;
  const policyVersion = requiredText(input.policyVersion, "policyVersion");
  if (isFailure(policyVersion)) return policyVersion;
  if (input.evaluation.candidateHash !== candidateBodyHash) {
    return domainFailure(
      "invalid_input",
      "continuity evaluation candidate hash does not match the candidate body hash",
    );
  }
  if (!candidateOwnedByProject(db, projectId, input.candidateKind, input.evaluation.candidateId)) {
    return domainFailure("not_found", "Continuity candidate not found in project scope");
  }
  const sourceFingerprint = continuityGateSourceFingerprint({
    candidateBodyHash,
    snapshotCanonicalHash,
    policyVersion,
    evidenceVersion: input.evaluation.evidenceVersion,
  });
  const created = createOrReuseDeliveryGateRun(db, context, {
    candidateKind: input.candidateKind,
    candidateId: input.evaluation.candidateId,
    policyVersion,
    sourceFingerprint,
  });
  if (!created.ok) return created;
  const run = created.value;

  const checks =
    input.evaluation.checks.length > 0
      ? input.evaluation.checks.map((check) => ({
          checkSource: "visual" as const,
          checkId: `continuity:${check.checkId}`,
          status: continuityCheckStatus(check.status),
          ruleSource: input.evaluation.evidenceVersion,
          expected: {
            subjectId: check.subjectId,
            subjectKind: check.subjectKind,
            facet: check.facet,
          },
          actual: {
            detailCode: check.detailCode,
            frameTimestampMs: check.frameTimestampMs,
            visionModelId: input.evaluation.visionModelId,
            visionPromptVersion: input.evaluation.visionPromptVersion,
          },
          detail: check.detailCode,
        }))
      : [
          {
            checkSource: "visual" as const,
            checkId: "continuity:availability",
            status: "unchecked" as const,
            ruleSource: input.evaluation.evidenceVersion,
            expected: { status: "available" },
            actual: { reasonCode: input.evaluation.reasonCode ?? "evidence_unavailable" },
            detail: input.evaluation.reasonCode ?? "evidence_unavailable",
          },
        ];
  for (const check of checks) {
    const recorded = recordDeliveryGateResult(db, context, run.id, check);
    if (!recorded.ok) return recorded;
  }

  // A human decision is provenance, not a placeholder for the evaluator. New
  // automatic evidence can be attached idempotently but never changes it.
  let finalRun = run;
  if (!run.manualDecision && run.status !== "manual") {
    const targetStatus: DeliveryGateRunStatus =
      input.evaluation.status === "pass"
        ? "pass"
        : input.evaluation.status === "fail"
          ? "fail"
          : "unchecked";
    const status = setDeliveryGateRunStatus(db, context, run.id, targetStatus);
    if (!status.ok) return status;
    finalRun = status.value;
  }
  const results = listDeliveryGateResults(db, context, run.id);
  if (!results.ok) return results;
  return domainSuccess({ run: finalRun, results: results.value, sourceFingerprint }, [], {
    reused: created.reused === true,
  });
}

// ---------------------------------------------------------------------------
// Shared quality-evidence bridge (G-01, contracts.md QE)
// ---------------------------------------------------------------------------

/**
 * Persist one shared `QualityEvidence` verdict against a gate run.
 *
 * The evidence is stored as a named `quality_evidence` check whose id is the
 * evidence id (idempotent replays reuse the row; different content under the
 * same id fails like any other named check). The verdict mapping is strict:
 * `pass` → pass, `fail` → fail, `uncertain` → unchecked — an uncertain
 * checker can never let the run pass, and a failing evidence blocks it. The
 * evidence must be about the gate run's own candidate; evidence recorded for
 * a different candidate is rejected instead of silently blended in.
 */
export function recordQualityEvidence(
  db: MarkArtLandDb,
  context: OperationContext,
  gateRunId: string,
  evidence: QualityEvidence,
): DomainResult<DeliveryGateResult> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot accept new evidence",
    );
  }
  if (evidence.candidateId !== run.candidateId) {
    return domainFailure(
      "invalid_input",
      "quality evidence belongs to a different candidate than the gate run",
      {
        retryable: false,
        details: { evidenceCandidate: evidence.candidateId, runCandidate: run.candidateId },
      },
    );
  }
  const status: DeliveryGateCheckStatus =
    evidence.verdict === "pass" ? "pass" : evidence.verdict === "fail" ? "fail" : "unchecked";
  return recordDeliveryGateResult(db, context, runId, {
    checkSource: "quality_evidence",
    checkId: evidence.evidenceId,
    status,
    ruleSource: `checker:${evidence.checker.checkerId}@v${evidence.checker.checkerVersion}`,
    expected: { verdict: evidence.verdict, kind: evidence.kind },
    actual: {
      candidateHash: evidence.candidateHash,
      planVersion: evidence.planRef.planVersion,
      timeRanges: evidence.timeRanges,
      confidence: evidence.confidence,
      referenceHashes: evidence.referenceHashes,
    },
    detail: evidence.reason,
  });
}
