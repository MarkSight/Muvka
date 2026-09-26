/**
 * 项目任务列表入口：读任务队列，或提交批量动作（重试失败、取消未完成）。
 *
 * 数据通道：任务中心页 → 本路由 → `TaskCenter`（内存中的队列与投影）加任务表；展示用的模型与缩略图
 * 由 `taskPresentation` / `taskThumbnail` 补齐。
 * 边界：本层不建任务、不改任务状态机；单个任务的取消/重试/删除各有自己的子路由。
 * 鉴权与隔离：`requireProject`；列表与批量动作都以 `projectId` 为过滤条件。
 */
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

/**
 * 读任务列表，最新的在前。
 *
 * 输出：`{tasks}`，每行是任务行加 `payload` 与 `thumbnailPath`。列表最多 200 条（按 `createdAt` 倒序截断），
 * 更早的历史不在这里返回。
 * 行级处理：`model` 为空的行补上按项目与类型解析出的默认模型（解析不出保持 `null`）；`thumbnailPath` 取
 * 目标对象的预览图，没有该类型缩略图时为 `null`。轨任务（`relatedObject.kind` 为 `video_track`）在
 * payload 缺 `scriptEpisodeId` 时用轨上的分集补一个，只补展示字段，不回写 payload。
 * 错误：404 `not_found`。
 * 副作用：无。
 */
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

/**
 * 提交一个任务批量动作。
 *
 * 鉴权与隔离：`requireProject`；`retry_batch` 把 `projectId` 一起交给 `retryFailedBatch` 逐个复查归属，
 * `cancel_unfinished` 只影响本项目。
 * 输入：body 形如 `{action, taskIds}`，没有 zod schema——`taskIds` 手写校验（必须是数组、1 到 50 个、
 * 每个都是去空白后非空的字符串），`action` 只认 `retry_batch` 与 `cancel_unfinished`。
 * 输出：`retry_batch` 返回 `{retried, skipped}`——`retried` 是重排后的任务行，`skipped` 逐条给出
 * `reason`（`not_found` | `not_failed_at_retry_time`）；`cancel_unfinished` 返回 `{cancelled}`，是取消条数。
 * 错误：404 `not_found`；400 `invalid_input`（`taskIds` 不合法）或 `unsupported_action`（未知动作）。
 * 副作用：`retry_batch` 逐个重排失败任务（非失败态、找不到或不属于本项目的跳过并列原因）；
 * `cancel_unfinished` 取消本项目全部 pending/running 任务。批量重试不是事务性的，中途出错时已重排的保持重排。
 * 幂等：`retry_batch` 重复提交时，已重排（变成 pending）的任务会被跳过，因此可以安全重放。
 */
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
