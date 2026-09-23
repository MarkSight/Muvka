import { type MarkArtLandDb, scriptEpisodes } from "@markartland/db";
import {
  type ContinuityAdmissionResult,
  ContinuityAdmissionResultSchema,
  type ContinuityAuditResult,
  ContinuityEnforcement,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity } from "./continuityAudit";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";

const ContinuityAdmissionInputSchema = z
  .object({
    projectId: z.string().trim().min(1),
    episodeId: z.string().trim().min(1),
    confirmed: z.boolean().optional().default(false),
  })
  .strict();

export type ContinuityAdmissionInput = z.input<typeof ContinuityAdmissionInputSchema>;

/**
 * Sole server-side owner for continuity admission decisions.
 *
 * The function is read-only and idempotent. Callers must invoke it after the
 * ordinary task-entrypoint policy and before `createOrReuseActive`. Enforcement
 * is applied to the audit's own determinism tags and never re-derives a visual
 * rule:
 * - `off`: audit `pass` or findings are admitted as-is, but an `unavailable`
 *   read model never becomes ready;
 * - `warn`: deterministic blocks and every unverifiable item require the typed
 *   `confirmed` flag;
 * - `block_deterministic`: a `blocked` finding tagged `deterministic` is not
 *   bypassable by confirmation, while `unverifiable` items still surface as a
 *   confirmation requirement instead of a pass.
 */
export function admitEpisodeContinuity(
  db: MarkArtLandDb,
  input: ContinuityAdmissionInput,
): DomainResult<ContinuityAdmissionResult> {
  const parsed = ContinuityAdmissionInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid continuity admission input", {
      details: parsed.error.flatten(),
    });
  }

  const { projectId, episodeId, confirmed } = parsed.data;
  const audit = auditEpisodeContinuity(db, { projectId, episodeId });
  if (audit.status === "unavailable") {
    return admissionResult({
      decision: "unavailable",
      requiresConfirmation: false,
      errorCode: "continuity_unavailable",
      audit,
    });
  }

  let enforcement: z.infer<typeof ContinuityEnforcement>;
  try {
    const episode = db
      .select({ enforcement: scriptEpisodes.continuityEnforcement })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get();
    const parsedEnforcement = ContinuityEnforcement.safeParse(episode?.enforcement);
    if (!parsedEnforcement.success) {
      return domainFailure("operation_failed", "Episode continuity enforcement is invalid");
    }
    enforcement = parsedEnforcement.data;
  } catch {
    return admissionResult({
      decision: "unavailable",
      requiresConfirmation: false,
      errorCode: "continuity_unavailable",
      audit: unavailableAudit(episodeId),
    });
  }

  if (enforcement === "off" || audit.status === "pass") {
    return admissionResult({
      decision: "ready",
      requiresConfirmation: false,
      errorCode: null,
      audit,
    });
  }

  // A deterministic block is the only finding that may not be confirmed away,
  // and only `block_deterministic` turns it into a hard decision.
  const deterministicBlock = hasDeterministicBlock(audit);
  if (enforcement === "block_deterministic" && deterministicBlock) {
    return admissionResult({
      decision: "blocked",
      requiresConfirmation: false,
      errorCode: "continuity_blocked",
      audit,
    });
  }

  if (confirmed) {
    return admissionResult({
      decision: "ready",
      requiresConfirmation: false,
      errorCode: null,
      audit,
    });
  }

  return admissionResult({
    decision: "requires_confirmation",
    requiresConfirmation: true,
    errorCode: "continuity_confirmation_required",
    audit,
  });
}

/**
 * A `blocked` finding whose determinism tag says it is provable. An untagged
 * item is treated as not proven, so it can require confirmation but never
 * becomes a hard block.
 */
function hasDeterministicBlock(audit: ContinuityAuditResult): boolean {
  return audit.items.some(
    (item) => item.status === "blocked" && item.determinism === "deterministic",
  );
}

function unavailableAudit(episodeId: string): ContinuityAuditResult {
  return {
    episodeId,
    status: "unavailable",
    items: [
      {
        code: "continuity_audit_unavailable",
        status: "unavailable",
        episodeId,
        determinism: "unverifiable",
        object: { kind: "episode", id: episodeId },
        reason: "The deterministic continuity read model is unavailable.",
        remediation:
          "Retry after the episode data is available; do not treat this result as a pass.",
      },
    ],
  };
}

function admissionResult(
  value: ContinuityAdmissionResult,
): DomainResult<ContinuityAdmissionResult> {
  return domainSuccess(ContinuityAdmissionResultSchema.parse(value));
}
