/**
 * 审计查询入口（只读）：按 trace、会话、任务或项目列出审计记录。
 *
 * 数据通道：`auditOwner`（写进独立的 `audit.db`）→ 本路由 → 审计面板。
 * 隔离：`requireProject`；查单条 trace 时再比对 `trace.project_id`，别的项目的 traceId 一律按不存在处理。
 * 边界：只读；写 trace 的是各业务 owner 与 worker，本文件不产生审计事件。
 */

import { auditOwner } from "@/lib/server/audit/auditOwner";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/**
 * 查审计记录。
 *
 * 鉴权与隔离：`requireProject`；单 trace 命中别的项目时按不存在处理。
 * 输入：query 四选一——`traceId`（单条 trace 加完整事件流）、`sessionId`、`taskId`，都不带给本项目
 * 最近的若干条；`limit` 缺省 50，不是有限数时同样按 50。
 * 成功：单 trace 时 `{trace, events}`；否则 `{traces, dropped}`。
 * 错误：项目不可见、或 trace 不属于该项目 404 `not_found`。
 * 副作用：无。`dropped` 是背压丢弃计数，大于 0 就说明结果不完整，前端要提示。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const traceId = url.searchParams.get("traceId");
  if (traceId) {
    const trace = auditOwner.getTrace(traceId);
    if (!trace || trace.project_id !== projectId) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    return NextResponse.json({ trace, events: auditOwner.getEvents(traceId) });
  }

  const limit = Number(url.searchParams.get("limit") ?? "50");
  const traces = auditOwner.listTraces({
    projectId,
    sessionId: url.searchParams.get("sessionId") ?? undefined,
    taskId: url.searchParams.get("taskId") ?? undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });
  return NextResponse.json({ traces, dropped: auditOwner.droppedCount() });
}
