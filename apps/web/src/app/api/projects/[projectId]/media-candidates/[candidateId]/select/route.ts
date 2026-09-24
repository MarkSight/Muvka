import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { selectMediaCandidate } from "@/lib/server/mediaCandidates";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Explicit gate confirmation for selecting a candidate (T-E06-F03-036).
 *
 * `selectMediaCandidate` accepts a `warn`/`unavailable` candidate only under a
 * strict confirmation; the plain PATCH route stays confirmation-free, so this
 * route carries the user's decision (strict boolean plus actor/reason) and the
 * D-010 optimistic guard for replacing a canonical selection. It decides
 * nothing itself — the selection owner re-checks the gate fingerprint.
 */
const Body = z
  .object({
    // Strict boolean: the string "true" is not a confirmation.
    confirmed: z.boolean(),
    actor: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(500),
    expectedSelectedCandidateId: z.string().trim().min(1).nullable().optional(),
  })
  .strict();

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

export async function POST(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const result = selectMediaCandidate(db, {
    projectId,
    candidateId,
    confirmation: {
      confirmed: parsed.data.confirmed,
      actor: parsed.data.actor,
      reason: parsed.data.reason,
    },
    ...(parsed.data.expectedSelectedCandidateId !== undefined
      ? { expectedSelectedCandidateId: parsed.data.expectedSelectedCandidateId }
      : {}),
  });
  if ("error" in result) {
    const status =
      result.error === "candidate_not_found"
        ? 404
        : result.error === "selected_candidate_conflict" ||
            result.error === "visual_gate_confirmation_required" ||
            result.error === "candidate_visual_mismatch"
          ? 409
          : 400;
    return NextResponse.json(
      { error: result.error, code: result.error, gate: result.gate },
      { status },
    );
  }
  return NextResponse.json({
    candidate: result.candidate,
    gate: result.gate,
    provenance: result.provenance,
  });
}
