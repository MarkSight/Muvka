import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { withDisplayTaskModels } from "@/lib/server/taskPresentation";
import { deleteTaskBatch, retryFailedBatch } from "@/lib/server/taskRetry";
import { resolveTaskThumbnails } from "@/lib/server/taskThumbnail";
import { videoTracks } from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

const BATCH_ACTIONS_MAX_IDS = 50;

/** Shared request guard for the id-list batch actions (retry_batch / delete_batch). */
function readBatchTaskIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > BATCH_ACTIONS_MAX_IDS) {
    return null;
  }
  const valid = value.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  return valid.length === value.length ? valid : null;
}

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
  if (body.action === "retry_batch" || body.action === "delete_batch") {
    const taskIds = readBatchTaskIds(body.taskIds);
    if (!taskIds) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    const { db, taskCenter } = serverContext();
    if (body.action === "delete_batch") {
      return NextResponse.json(deleteTaskBatch(taskCenter, taskIds, projectId));
    }
    return NextResponse.json(retryFailedBatch(db, taskCenter, taskIds, projectId));
  }
  if (body.action !== "cancel_unfinished") {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }
  const { taskCenter } = serverContext();
  return NextResponse.json(taskCenter.cancelAll(projectId));
}
