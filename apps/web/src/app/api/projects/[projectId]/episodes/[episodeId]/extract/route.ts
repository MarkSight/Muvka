import { serverContext } from "@/lib/server/context";
import { updateScriptEpisodeState } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { scriptEpisodes } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/** Queue asset extraction for one script episode. */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const episode = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!episode.content.trim()) {
    return NextResponse.json({ error: "episode_has_no_content" }, { status: 400 });
  }

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("asset_extraction", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "asset_extraction",
    relatedObject: { kind: "script_episode", id: episodeId },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Extract assets from ${episode.name || `EP${episode.episode}`}`,
    payload: { scriptEpisodeIds: [episodeId] },
    maxRetries: 0,
  });
  if (!result.reused) {
    updateScriptEpisodeState(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      episodeId,
      { extractState: "queued" },
    );
  }
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}
