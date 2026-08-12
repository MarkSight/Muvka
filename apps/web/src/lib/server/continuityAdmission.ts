import { type MarkArtLandDb, scriptEpisodes } from "@markartland/db";
import {
  type ContinuityAdmissionResult,
  ContinuityAdmissionResultSchema,
  ContinuityEnforcement,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity } from "./continuityAudit";
import {
  type DomainResult,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";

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
 * ordinary task-entrypoint policy and before `createOrReuseActive`. A warning
 * can only be bypassed by the typed `confirmed` flag; deterministic blocks and
 * unavailable evidence never become ready through confirmation.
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
      audit: {
        episodeId,
        status: "unavailable",
        items: [
          {
            code: "continuity_audit_unavailable",
            status: "unavailable",
            episodeId,
            object: { kind: "episode", id: episodeId },
            reason: "The deterministic continuity read model is unavailable.",
            remediation:
              "Retry after the episode data is available; do not treat this result as a pass.",
          },
        ],
      },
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

  if (enforcement === "block_deterministic" && audit.status === "blocked") {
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

function admissionResult(
  value: ContinuityAdmissionResult,
): DomainResult<ContinuityAdmissionResult> {
  return domainSuccess(ContinuityAdmissionResultSchema.parse(value));
}
