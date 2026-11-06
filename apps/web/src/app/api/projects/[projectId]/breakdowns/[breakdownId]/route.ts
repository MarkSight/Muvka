/**
 * 单次拉片的读取与删除（D-807）。
 *
 * 鉴权与隔离：`requireProject`；他人项目、不存在、不属于本项目都是 404。
 * 删除的级联语义归 `deleteReferenceBreakdown`：取消活动任务、删镜头与该拉片的全部建议、删中间产物目录；
 * 已采纳到分镜的值是分镜自己的数据，不回滚。
 */
import { serverContext } from "@/lib/server/context";
import { deleteReferenceBreakdown } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { requireProject } from "@/lib/server/guard";
import { getReferenceBreakdown } from "@/lib/server/referenceBreakdownView";
import { NextResponse } from "next/server";
import { breakdownFailure, toBreakdownResponse, toShotResponse } from "../contract";

type Params = { params: Promise<{ projectId: string; breakdownId: string }> };

/**
 * 读报告与按序排列的镜头。
 * 输出：`{ breakdown, shots }`，镜头带代表帧 URL，不含宿主路径与扫描 checkpoint。错误：404 `not_found`。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, breakdownId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const view = getReferenceBreakdown(serverContext().db, projectId, breakdownId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({
    breakdown: toBreakdownResponse(view.breakdown),
    shots: view.shots.map((shot) => toShotResponse(projectId, shot)),
  });
}

/**
 * 删除一次拉片。输出：`{ deleted: true }`。错误：404 `not_found`。
 * 幂等：已删除的再次删除得到 404，不是 200。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, breakdownId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const result = deleteReferenceBreakdown(db, {
    projectId,
    breakdownId,
    cancelTask: (taskId) => taskCenter.cancel(taskId),
  });
  if (!result.ok) {
    const failure = breakdownFailure(result);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  return NextResponse.json({ deleted: true });
}
