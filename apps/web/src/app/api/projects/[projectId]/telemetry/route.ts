/**
 * 项目维度的遥测事件读取入口，诊断面板用它看最近的 AI 调用事件。
 *
 * 边界：事件的采集、缓冲与落盘都在 `lib/server/telemetry/telemetryOwner.ts`（进程内单例，`local` 模式走
 * 本地库、`off` 模式不记录），本层只是它的读适配。写什么事件由各调用点决定。
 * 鉴权与隔离：`requireProject`；查询强制带 `projectId`，`sessionId` / `taskId` / `traceId` 只是可选的
 * 附加过滤，不能用来跨项目取数。
 */
import { requireProject } from "@/lib/server/guard";
import { telemetryOwner } from "@/lib/server/telemetry/telemetryOwner";
import { NextResponse } from "next/server";

/**
 * 读最近一批遥测事件。
 *
 * 输入：query `limit`（缺省 50，上限 500 由 owner 收口；非数字按 50 处理，负数会被夹到 1）、
 * `sessionId` / `taskId` / `traceId` 三个可选过滤。
 * 输出：`{mode, dropped, events}`——`mode` 是 `off` | `local` | `otlp`，`dropped` 是采集或落盘失败被
 * 丢弃的条数（说明返回的 `events` 不是全量），`events` 按时间倒序、最多 `limit` 条。
 * 错误：404 `not_found`。
 * 副作用：无；只读，不触发 flush。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const events = telemetryOwner.listEvents({
    projectId,
    sessionId: url.searchParams.get("sessionId") ?? undefined,
    taskId: url.searchParams.get("taskId") ?? undefined,
    traceId: url.searchParams.get("traceId") ?? undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });

  return NextResponse.json({
    mode: telemetryOwner.currentMode(),
    dropped: telemetryOwner.droppedCount(),
    events,
  });
}
