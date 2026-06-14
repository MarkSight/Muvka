import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { storyboardAssets, storyboards } from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Storyboard rows, optionally scoped to one script episode via
 * ?scriptEpisodeId=…. Each row's ordered asset references ride along.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const scriptEpisodeId = new URL(req.url).searchParams.get("scriptEpisodeId");

  const { db } = serverContext();
  const rows = db
    .select()
    .from(storyboards)
    .where(
      scriptEpisodeId
        ? and(
            eq(storyboards.projectId, projectId),
            eq(storyboards.scriptEpisodeId, scriptEpisodeId),
          )
        : eq(storyboards.projectId, projectId),
    )
    .orderBy(asc(storyboards.episode), asc(storyboards.sceneNo), asc(storyboards.order))
    .all();

  const assetLinks =
    rows.length > 0
      ? db
          .select()
          .from(storyboardAssets)
          .where(
            inArray(
              storyboardAssets.storyboardId,
              rows.map((r) => r.id),
            ),
          )
          .orderBy(asc(storyboardAssets.order))
          .all()
      : [];

  return NextResponse.json({ storyboards: rows, storyboardAssets: assetLinks });
}
