/**
 * 任务行删除入口，任务中心里删掉一条已结束的任务记录。
 *
 * 边界：只删任务行这一条历史记录，不取消、不回收素材；未结束的任务删不掉。
 * 鉴权与隔离：`requireProject`，且项目归属直接作为 `TaskCenter.remove` 的第二道参数，跨项目删不动。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

/**
 * 删除一条已结束的任务行。
 *
 * 输入：没有 body；`taskId` 取自路径。
 * 输出：`{deleted: true}`。
 * 错误：404 `not_found`——任务不存在、不属于本项目，或还停在 pending/running（它的结果与失败记录仍归
 * worker 所有，不能删）；三种情况刻意同一个响应。
 * 副作用：删任务行；文件与业务行不动。
 * 幂等：重复调用返回 404（行已经不在了）。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { taskCenter } = serverContext();
  const deleted = taskCenter.remove(taskId, projectId);
  if (!deleted) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
