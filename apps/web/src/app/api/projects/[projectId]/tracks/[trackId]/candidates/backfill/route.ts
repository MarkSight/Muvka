import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { backfillCandidate } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ sourceCandidateId: z.string().min(1) });

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = backfillCandidate(
    serverContext().db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: `backfill:${trackId}:${parsed.data.sourceCandidateId}`,
    },
    trackId,
    parsed.data.sourceCandidateId,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  return NextResponse.json(result.value);
}
