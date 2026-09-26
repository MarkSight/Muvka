/**
 * 任务耗时估算入口，任务卡片用它显示 ETA。
 *
 * 边界：统计口径、样本窗口与降级都在 `lib/server/taskDurationEstimate.ts`；本层只解析 query 与项目归属。
 * 鉴权与隔离：`requireProject`；统计按 `projectId` 取本项目样本，不足时才退回全库同类型样本。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { estimateTaskDuration } from "@/lib/server/taskDurationEstimate";
import { TaskType } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 估算某类任务的耗时。
 *
 * 输入：query `type`，取值必须是 `packages/shared` 的 `TaskType` 枚举项（不合法返回 400，不做兜底）。
 * 输出：`{estimate}`——有样本时是 `{source: "project"|"global", sampleSize, p50Ms, p90Ms}`（毫秒），
 * 样本不足时是 `{source: "insufficient_data"}`，调用方应隐藏 ETA 而不是显示 0。
 * 错误：404 `not_found`；400 `invalid_input`（缺 `type` 或不在枚举内，附 `fields`）。
 * 副作用：无，只读任务表的已完成行。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const type = new URL(req.url).searchParams.get("type");
  const parsed = TaskType.safeParse(type);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  return NextResponse.json({ estimate: estimateTaskDuration(db, projectId, parsed.data) });
}
