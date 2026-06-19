import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  assets,
  chapters,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboards,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Per-stage content counts for the agent console roadmap. Cheap aggregate read
 * over the local sqlite db — used only to mark which pipeline stages have been
 * started. Keys match ScenarioStage.countKey in the scenario registry.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();

  const counts = {
    chapters: db
      .select({ id: chapters.id })
      .from(chapters)
      .where(eq(chapters.projectId, projectId))
      .all().length,
    scriptEpisodes: db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, projectId))
      .all().length,
    storyboards: db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(eq(storyboards.projectId, projectId))
      .all().length,
    canvases: db
      .select({ id: episodeProductionWorkspaces.id })
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          eq(episodeProductionWorkspaces.kind, "infinite_canvas"),
        ),
      )
      .all().length,
    assets: db.select({ id: assets.id }).from(assets).where(eq(assets.projectId, projectId)).all()
      .length,
    tasks: taskCenter.list(projectId).length,
  };

  return NextResponse.json({ counts });
}
