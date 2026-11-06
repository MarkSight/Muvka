/**
 * 单任务查询入口：任务中心按 id 补取一条任务（例如列表分页之外的旧任务）。
 *
 * 边界：只读；返回形状与列表行一致（补默认模型、缩略图、轨任务分集）。
 * 鉴权与隔离：`requireProject`；任务行再按 `projectId` 比对，跨项目的任务按 404 处理（不泄露存在性）。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { withDisplayTaskModels } from "@/lib/server/taskPresentation";
import { resolveTaskThumbnails } from "@/lib/server/taskThumbnail";
import { readVideoRemoteRecoveryView } from "@/lib/server/videoRemoteRecovery";
import { videoTracks } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

/**
 * 读一条任务。
 *
 * 输出：`{task}`，任务行加 `payload` 与 `thumbnailPath`；`video_generation` 任务另附
 * `remoteRecovery`（最新候选的恢复进度，无候选为 null，D-1116）。
 * 错误：404 `not_found`（项目不可见，或任务不存在/不属于本项目）。
 * 副作用：无。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const row = taskCenter.get(taskId);
  if (!row || row.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const [task] = withDisplayTaskModels(db, projectId, [row]);
  const thumbnailPath = resolveTaskThumbnails(db, [row]).get(row.id) ?? null;
  // 与列表一致：轨任务 payload 缺分集时用轨上的分集补展示字段，不回写。
  let payload = row.payload;
  if (row.relatedObject?.kind === "video_track" && typeof payload.scriptEpisodeId !== "string") {
    const track = db
      .select({ scriptEpisodeId: videoTracks.scriptEpisodeId })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, row.relatedObject.id)))
      .get();
    if (track?.scriptEpisodeId) payload = { ...payload, scriptEpisodeId: track.scriptEpisodeId };
  }
  const remoteRecovery =
    row.type === "video_generation"
      ? readVideoRemoteRecoveryView(db, { projectId, taskId: row.id })
      : undefined;
  return NextResponse.json({
    task: {
      ...task,
      payload,
      thumbnailPath,
      ...(remoteRecovery === undefined ? {} : { remoteRecovery }),
    },
  });
}
