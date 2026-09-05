import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { withDisplayTaskModels } from "@/lib/server/taskPresentation";
import { retryFailedBatch } from "@/lib/server/taskRetry";
import { resolveTaskThumbnails } from "@/lib/server/taskThumbnail";
import { videoTracks } from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

const RETRY_BATCH_MAX_IDS = 50;

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const rows = taskCenter
    .list(projectId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 200);
  const decorated = withDisplayTaskModels(db, projectId, rows);
  const thumbnails = resolveTaskThumbnails(db, rows);
  const trackIds = rows
    .map((task) => (task.relatedObject?.kind === "video_track" ? task.relatedObject.id : null))
    .filter((id): id is string => id !== null);
  const trackEpisodeIds = new Map(
    trackIds.length > 0
      ? db
          .select({ id: videoTracks.id, scriptEpisodeId: videoTracks.scriptEpisodeId })
          .from(videoTracks)
          .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, trackIds)))
          .all()
          .map((track) => [track.id, track.scriptEpisodeId] as const)
      : [],
  );
  return NextResponse.json({
    tasks: decorated.map((task) => {
      const fallbackEpisodeId =
        task.relatedObject?.kind === "video_track"
          ? (trackEpisodeIds.get(task.relatedObject.id) ?? null)
          : null;
      const payload =
        fallbackEpisodeId && typeof task.payload.scriptEpisodeId !== "string"
          ? { ...task.payload, scriptEpisodeId: fallbackEpisodeId }
          : task.payload;
      return { ...task, payload, thumbnailPath: thumbnails.get(task.id) ?? null };
    }),
  });
}

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const body = (await readJsonBodyOrNull(req)) as { action?: string; taskIds?: unknown };
  if (body.action === "retry_batch") {
    const taskIds = body.taskIds;
    const validTaskIds = Array.isArray(taskIds)
      ? taskIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (
      !Array.isArray(taskIds) ||
      taskIds.length < 1 ||
      taskIds.length > RETRY_BATCH_MAX_IDS ||
      validTaskIds.length !== taskIds.length
    ) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    const { db, taskCenter } = serverContext();
    return NextResponse.json(retryFailedBatch(db, taskCenter, validTaskIds, projectId));
  }
  if (body.action !== "cancel_unfinished") {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }
  const { taskCenter } = serverContext();
  return NextResponse.json(taskCenter.cancelAll(projectId));
}
