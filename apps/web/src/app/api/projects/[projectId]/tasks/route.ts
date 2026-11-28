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
import { TASK_BATCH_MAX_IDS } from "@/lib/taskBatch";
import { videoTracks } from "@muvka/db";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Shared request guard for the id-list batch actions (retry_batch / delete_batch). */
function readBatchTaskIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > TASK_BATCH_MAX_IDS) {
    return null;
  }
  const valid = value.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  return valid.length === value.length ? valid : null;
}

/** 单页终态任务条数：默认值保持旧版 200 的兼容，上限防止一次拖空整张表。 */
const DEFAULT_PAGE_LIMIT = 200;
const MAX_PAGE_LIMIT = 500;

/** 游标是上一页最后一条终态任务的 `createdAt:id`（base64url），按 (createdAt, id) 倒序严格取其后。 */
function encodeCursor(task: { createdAt: number; id: string }): string {
  return Buffer.from(`${task.createdAt}:${task.id}`).toString("base64url");
}

function decodeCursor(value: string): { createdAt: number; id: string } | null {
  const text = Buffer.from(value, "base64url").toString("utf8");
  const split = text.indexOf(":");
  if (split < 1) return null;
  const createdAt = Number(text.slice(0, split));
  const id = text.slice(split + 1);
  return Number.isFinite(createdAt) && id ? { createdAt, id } : null;
}

function isActive(state: string): boolean {
  return state === "pending" || state === "running";
}

/** 倒序比较：createdAt 大的在前，同时间戳按 id 倒序，保证分页顺序稳定。 */
function compareDesc(a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * 读任务列表，最新的在前。
 *
 * 输入：查询参数 `limit`（终态任务每页条数，默认 200、最大 500）与 `cursor`（上一页返回的 `nextCursor`）。
 * 输出：`{tasks, nextCursor}`。排队 / 运行中的任务永远全部返回（只在第一页，不随翻页重复，不占 `limit`）；
 * 终态任务按 `createdAt` 倒序分页，`nextCursor` 为 `null` 表示没有更早的历史。
 * 行级处理：每行是任务行加 `payload` 与 `thumbnailPath`；`model` 为空的行补上按项目与类型解析出的默认模型
 * （解析不出保持 `null`）；轨任务（`relatedObject.kind` 为 `video_track`）在 payload 缺 `scriptEpisodeId`
 * 时用轨上的分集补一个，只补展示字段，不回写 payload。单任务端点 `[taskId]/route.ts` 用同一套装饰规则。
 * 错误：404 `not_found`；400 `invalid_input`（`limit` 或 `cursor` 无法解析）。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  const limit = limitParam === null ? DEFAULT_PAGE_LIMIT : Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const cursorParam = url.searchParams.get("cursor");
  const cursor = cursorParam === null ? null : decodeCursor(cursorParam);
  if (cursorParam !== null && !cursor) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const { db, taskCenter } = serverContext();
  const all = taskCenter.list(projectId).sort(compareDesc);
  const active = cursor ? [] : all.filter((task) => isActive(task.state));
  const finished = all
    .filter((task) => !isActive(task.state))
    .filter((task) => !cursor || compareDesc(cursor, task) < 0);
  const page = finished.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = finished.length > limit && last ? encodeCursor(last) : null;
  const rows = [...active, ...page].sort(compareDesc);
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
    nextCursor,
  });
}

/**
 * 提交一个任务批量动作。
 *
 * 鉴权与隔离：`requireProject`；`retry_batch` 把 `projectId` 一起交给 `retryFailedBatch` 逐个复查归属，
 * `cancel_unfinished` 只影响本项目。
 * 输入：body 形如 `{action, taskIds}`，没有 zod schema——`taskIds` 手写校验（必须是数组、1 到 50 个、
 * 每个都是去空白后非空的字符串）。`delete_batch` 与 `retry_batch` 共用这个上限。
 * 输出：`retry_batch` 返回 `{retried, skipped}`——`retried` 是重排后的任务行，`skipped` 逐条给出
 * `reason`（`not_found` | `not_failed_at_retry_time`）；`delete_batch` 返回 `{deleted, skipped}`；
 * `cancel_unfinished` 返回 `{cancelled}`，是取消条数。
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
