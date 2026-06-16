import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { selectMediaCandidate } from "@/lib/server/mediaCandidates";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

export async function PATCH(_req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const result = selectMediaCandidate(db, { projectId, candidateId });
  if ("error" in result) {
    const status = result.error === "candidate_not_found" ? 404 : 400;
    return NextResponse.json({ error: result.error }, { status });
  }
  return NextResponse.json({ candidate: result.candidate });
}
