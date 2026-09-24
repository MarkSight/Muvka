import type { MarkArtLandDb } from "@markartland/db";
import {
  type ContinuityGenerationAdmissionInput,
  admitContinuityGeneration,
} from "./continuityGenerationAdmission";

/**
 * Adapter used by page, Agent and batch task consumers. It preserves the
 * established public error vocabulary while carrying the shared admission's
 * decision facts unchanged for callers that need to display them.
 */
export function admitGenerationConsumer(
  db: MarkArtLandDb,
  input: ContinuityGenerationAdmissionInput,
) {
  const result = admitContinuityGeneration(db, input);
  if (!result.ok) return result;
  const admission = result.value;
  if (admission.decision === "ready") {
    return {
      ok: true as const,
      value: { ...admission, errorCode: null, audit: admission.episode?.audit ?? null },
    };
  }
  const errorCode =
    admission.decision === "requires_confirmation"
      ? "continuity_confirmation_required"
      : admission.decision === "blocked"
        ? "continuity_blocked"
        : "continuity_unavailable";
  return {
    ok: true as const,
    value: {
      ...admission,
      errorCode,
      audit: admission.episode?.audit ?? null,
    },
  };
}
