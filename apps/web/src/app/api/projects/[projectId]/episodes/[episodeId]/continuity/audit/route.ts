import { serverContext } from "@/lib/server/context";
import { auditEpisodeContinuity } from "@/lib/server/continuityAudit";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

const RouteParams = z
  .object({
    projectId: z.string().trim().min(1),
    episodeId: z.string().trim().min(1),
  })
  .strict();

/** Project-scoped projection of the authoritative deterministic continuity audit. */
export async function GET(_req: Request, ctx: Params) {
  const parsed = RouteParams.safeParse(await ctx.params);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { projectId, episodeId } = parsed.data;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const audit = auditEpisodeContinuity(serverContext().db, { projectId, episodeId });
  return NextResponse.json({ audit });
}
