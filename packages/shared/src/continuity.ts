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

/** Stable rule codes returned by the deterministic audit read model. */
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
]);
export type ContinuityAuditCode = z.infer<typeof ContinuityAuditCode>;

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
