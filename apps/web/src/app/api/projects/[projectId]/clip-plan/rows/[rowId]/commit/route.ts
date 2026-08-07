import { serverContext } from "@/lib/server/context";
import { commitClipPlanRow } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; rowId: string }> },
) {
  const { projectId, rowId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = commitClipPlanRow(serverContext().db, projectId, rowId);
  if (!result.ok) {
    if (result.error === "missing_assets") {
      return NextResponse.json({ error: result.error, ids: result.ids }, { status: 409 });
    }
    return NextResponse.json({ error: result.error }, { status: 404 });
  }
  return NextResponse.json(
    { episodeId: result.episodeId, episode: result.episode },
    { status: result.reused ? 200 : 201 },
  );
}
