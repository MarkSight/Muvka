import { z } from "zod";

/** Episode-level continuity behavior. Missing legacy values are interpreted by the owner as manual. */
export const ContinuityPolicy = z.enum(["manual", "none", "inherit_previous_output"]);
export type ContinuityPolicy = z.infer<typeof ContinuityPolicy>;

/** How deterministic audit findings affect generation admission. */
export const ContinuityEnforcement = z.enum(["off", "warn", "block_deterministic"]);
export type ContinuityEnforcement = z.infer<typeof ContinuityEnforcement>;

/**
 * Audit outcomes intentionally keep unknown evidence separate from a pass.
 * `unverifiable` is reserved for semantic details that cannot be proven from
 * normalized relations; `unavailable` means the read model itself was not available.
 */
export const ContinuityAuditStatus = z.enum([
  "pass",
  "warning",
  "unverifiable",
  "blocked",
  "unavailable",
]);
export type ContinuityAuditStatus = z.infer<typeof ContinuityAuditStatus>;

/**
 * Stable rule codes returned by the deterministic audit read model.
 *
 * The first block is the original relation/file-existence vocabulary. The
 * second block is the visual-closure vocabulary (design 失败语义 table): those
 * codes keep the design's exact names so page, Agent and batch entrypoints
 * surface the same code without a translation layer.
 */
export const ContinuityAuditCode = z.enum([
  "continuity_missing_image",
  "continuity_cross_project_reference",
  "continuity_dangling_reference",
  "continuity_conflicting_binding",
  "continuity_predecessor_output_missing",
  "continuity_role_incompatible",
  "continuity_derived_asset_state_conflict",
  "continuity_weather_unverifiable",
  "continuity_time_unverifiable",
  "continuity_clothing_unverifiable",
  "continuity_injury_unverifiable",
  "continuity_audit_unavailable",
  "ambiguous_identity",
  "reference_unavailable",
  "reference_capacity_insufficient",
  "continuity_state_conflict",
  "continuity_stale",
  "visual_gate_confirmation_required",
  "candidate_visual_mismatch",
  "unverifiable_legacy",
]);
export type ContinuityAuditCode = z.infer<typeof ContinuityAuditCode>;

/**
 * Whether one finding is provable from normalized facts.
 *
 * `deterministic` findings are comparisons the audit can prove (content hashes,
 * relation rows, shot state, the carrier of a frozen request); `unverifiable`
 * findings are absence of trustworthy evidence (legacy rows, missing
 * snapshot/spec/join, gate states that need a human). The two are never merged:
 * an enforcement level may block on the deterministic set and must still
 * surface the unverifiable set as a confirmation, never as a pass.
 */
export const ContinuityAuditDeterminism = z.enum(["deterministic", "unverifiable"]);
export type ContinuityAuditDeterminism = z.infer<typeof ContinuityAuditDeterminism>;

export const ContinuityObjectKind = z.enum([
  "episode",
  "storyboard",
  "video_track",
  "asset",
  "derived_asset",
  "video_candidate",
  "reference",
]);
export type ContinuityObjectKind = z.infer<typeof ContinuityObjectKind>;

/** One actionable audit finding. IDs remain explicit so consumers never parse `reason`. */
export const ContinuityAuditItemSchema = z.object({
  code: ContinuityAuditCode,
  status: ContinuityAuditStatus.exclude(["pass"]),
  episodeId: z.string().min(1),
  shotId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  object: z
    .object({
      kind: ContinuityObjectKind,
      id: z.string().min(1),
    })
    .optional(),
  reason: z.string().min(1),
  remediation: z.string().min(1),
  /**
   * How the finding was derived. The audit always emits it; it stays optional
   * on the wire so pre-existing items and external fixtures remain valid.
   * A missing tag is treated as not-proven, never as a pass.
   */
  determinism: ContinuityAuditDeterminism.optional(),
  /**
   * Machine-readable facts for the UI/Agent: material ids, semantic roles,
   * gate states, stale deltas. Never file paths, URLs, tokens or secrets.
   */
  details: z.record(z.unknown()).optional(),
});
export type ContinuityAuditItem = z.infer<typeof ContinuityAuditItemSchema>;

export const ContinuityAuditResultSchema = z.object({
  episodeId: z.string().min(1),
  status: ContinuityAuditStatus,
  items: z.array(ContinuityAuditItemSchema),
});
export type ContinuityAuditResult = z.infer<typeof ContinuityAuditResultSchema>;

/** Stable API-facing error codes; routes map these codes to localized messages and HTTP status. */
export const ContinuityErrorCode = z.enum([
  "continuity_blocked",
  "continuity_confirmation_required",
  "continuity_unavailable",
]);
export type ContinuityErrorCode = z.infer<typeof ContinuityErrorCode>;

export const ContinuityAdmissionDecision = z.enum([
  "ready",
  "requires_confirmation",
  "blocked",
  "unavailable",
]);
export type ContinuityAdmissionDecision = z.infer<typeof ContinuityAdmissionDecision>;

const ContinuityAdmissionBaseSchema = z.object({
  audit: ContinuityAuditResultSchema,
});

/**
 * Admission is a discriminated result so confirmation and error semantics
 * cannot drift independently across page, Agent, and batch entry points.
 */
export const ContinuityAdmissionResultSchema = z.discriminatedUnion("decision", [
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("ready"),
    requiresConfirmation: z.literal(false),
    errorCode: z.null(),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("requires_confirmation"),
    requiresConfirmation: z.literal(true),
    errorCode: z.literal("continuity_confirmation_required"),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("blocked"),
    requiresConfirmation: z.literal(false),
    errorCode: z.literal("continuity_blocked"),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("unavailable"),
    requiresConfirmation: z.literal(false),
    errorCode: z.literal("continuity_unavailable"),
  }),
]);
export type ContinuityAdmissionResult = z.infer<typeof ContinuityAdmissionResultSchema>;
