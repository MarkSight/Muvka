import { z } from "zod";
import { PlanIdSchema, productionError, productionOk } from "./creativePlan.js";
import type { ProductionResult } from "./creativePlan.js";

/**
 * QE — quality evidence and bounded repair proposals (contracts.md §QE).
 *
 * G owns these types; E consumes verdicts, E/D consume proposals. A generation
 * task or plain payload may attach evidence references but can never pre-fill
 * a verdict — empty or unavailable checks stay `uncertain`, never `pass`.
 */

export const QualityVerdictSchema = z.enum(["pass", "fail", "uncertain"]);
export type QualityVerdict = z.infer<typeof QualityVerdictSchema>;

/** The check families a plan/policy can require; each requirement names one. */
export const QualityCheckKindSchema = z.enum([
  "technical",
  "identity",
  "fact",
  "audio",
  "timeline",
]);
export type QualityCheckKind = z.infer<typeof QualityCheckKindSchema>;

export const QualityTimeRangeSchema = z
  .object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine(({ startMs, endMs }) => endMs >= startMs, { message: "timeRange end before start" });
export type QualityTimeRange = z.infer<typeof QualityTimeRangeSchema>;

export const QualityEvidenceSchema = z
  .object({
    evidenceId: PlanIdSchema,
    /** The exact media this verdict is about — hash, never a mutable URL. */
    candidateId: PlanIdSchema,
    candidateHash: z.string().min(1).max(256),
    planRef: z
      .object({ planId: PlanIdSchema, planVersion: z.number().int().nonnegative() })
      .strict(),
    policy: z
      .object({ policyId: PlanIdSchema, policyVersion: z.number().int().positive() })
      .strict(),
    checker: z
      .object({
        checkerId: z.string().min(1).max(200),
        checkerVersion: z.number().int().positive(),
      })
      .strict(),
    kind: QualityCheckKindSchema,
    timeRanges: z.array(QualityTimeRangeSchema).max(1000).default([]),
    verdict: QualityVerdictSchema,
    /** Human/machine-readable reason — every conclusion carries one. */
    reason: z.string().min(1).max(4000),
    /** Anchors/asset versions the judgement was made against. */
    referenceHashes: z.array(z.string().min(1).max(256)).max(100).default([]),
    /** Model-reported confidence is a coarse label, never a calibrated probability. */
    confidence: z.enum(["low", "medium", "high"]).nullable().default(null),
    capturedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type QualityEvidence = z.infer<typeof QualityEvidenceSchema>;

export function validateQualityEvidence(input: unknown): ProductionResult<QualityEvidence> {
  const parsed = QualityEvidenceSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "quality evidence schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}

/**
 * Aggregate evidence into one authoritative verdict:
 * - any `fail` → `fail`;
 * - all `pass` (non-empty) → `pass`;
 * - anything else — including empty evidence, unavailable checkers or unknowns
 *   — → `uncertain`. Uncertain NEVER resolves to pass.
 */
export function resolveQualityVerdict(evidences: readonly QualityEvidence[]): QualityVerdict {
  if (evidences.length === 0) return "uncertain";
  let sawUncertain = false;
  for (const evidence of evidences) {
    if (evidence.verdict === "fail") return "fail";
    if (evidence.verdict === "uncertain") sawUncertain = true;
  }
  return sawUncertain ? "uncertain" : "pass";
}

/**
 * Whether the current evidence set may back a delivery gate pass: every
 * required kind present with a pass verdict and matching candidate hash.
 */
export function canGatePassOnEvidence(options: {
  evidences: readonly QualityEvidence[];
  requiredKinds: readonly QualityCheckKind[];
  candidateHash: string;
}): boolean {
  const { evidences, requiredKinds, candidateHash } = options;
  // 无证据或无必需检查项都不能构成 pass：gate 必须有真实证据与明确要求。
  if (evidences.length === 0 || requiredKinds.length === 0) return false;
  const byKind = new Map<QualityCheckKind, QualityEvidence[]>();
  for (const evidence of evidences) {
    if (evidence.candidateHash !== candidateHash) continue;
    const bucket = byKind.get(evidence.kind) ?? [];
    bucket.push(evidence);
    byKind.set(evidence.kind, bucket);
  }
  return requiredKinds.every((kind) => {
    const bucket = byKind.get(kind);
    if (!bucket || bucket.length === 0) return false;
    return resolveQualityVerdict(bucket) === "pass";
  });
}

// ---------------------------------------------------------------------------
// RepairProposal — one concrete production decision, bounded and auditable
// ---------------------------------------------------------------------------

export const RepairChangeTargetSchema = z.enum([
  "plan",
  "anchor",
  "materials",
  "timeline",
  "prompt",
  "regenerate",
]);
export type RepairChangeTarget = z.infer<typeof RepairChangeTargetSchema>;

export const RepairProposalSchema = z
  .object({
    proposalId: PlanIdSchema,
    reason: z.string().min(1).max(4000),
    evidenceIds: z.array(PlanIdSchema).max(100).default([]),
    affected: z
      .object({
        shotIds: z.array(PlanIdSchema).max(200).default([]),
        groupIds: z.array(PlanIdSchema).max(200).default([]),
        anchorIds: z.array(PlanIdSchema).max(200).default([]),
        deliverableIds: z.array(PlanIdSchema).max(200).default([]),
      })
      .strict()
      .default({}),
    proposedChanges: z
      .array(
        z
          .object({
            target: RepairChangeTargetSchema,
            field: z.string().min(1).max(200).optional(),
            description: z.string().min(1).max(2000),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    regeneration: z
      .object({
        needed: z.boolean(),
        mode: z
          .enum(["text", "first", "last", "first_last", "reference", "edit", "extend"])
          .optional(),
        instruction: z.string().max(4000).optional(),
      })
      .strict(),
    /** Budget estimate state: unknown amounts are not zero and never assumed free. */
    budget: z
      .object({
        status: z.enum(["within_authorization", "requires_approval", "unknown"]),
        estimateMinor: z.number().int().nonnegative().optional(),
        currency: z.string().min(3).max(8).optional(),
        unknownAmount: z.boolean().default(false),
      })
      .strict(),
    /** 1-based repair round; auto repair stays bounded (default max 2). */
    attempt: z.number().int().positive().max(10),
  })
  .strict()
  .refine(
    ({ regeneration, affected }) => {
      if (!regeneration.needed) return true;
      return affected.groupIds.length > 0 || affected.shotIds.length > 0;
    },
    { message: "regeneration proposal must name affected groups or shots" },
  )
  .refine(({ budget }) => budget.status !== "unknown" || budget.unknownAmount, {
    message: "unknown budget status must set unknownAmount",
  });
export type RepairProposal = z.infer<typeof RepairProposalSchema>;

export function validateRepairProposal(input: unknown): ProductionResult<RepairProposal> {
  const parsed = RepairProposalSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "repair proposal schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}
