/**
 * 任务取消入口，任务中心列表上的「取消」按钮用它。
 *
 * 边界：只调 `TaskCenter.cancel`，不动任务行的其它字段；取消后的状态推进与终态副作用由任务中心与
 * worker 负责。
 * 鉴权与隔离：`requireProject`；任务行再按 `projectId` 比对，跨项目的任务按 404 处理（不泄露存在性）。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

/**
 * 取消一条任务。
 *
 * 输入：没有 body；`taskId` 取自路径。
 * 输出：`{task}`，取消后重新读出的行；行被并发删掉时退回取消前读到的那一行，不会返回空。
 * 错误：404 `not_found`（项目不可见，或任务不存在/不属于本项目）。
 * 副作用：排队中的任务直接落 `cancelled`；运行中的先写状态再向 worker 发中止信号（额度等 worker
 * 真正返回才释放）；已是终态的任务不动。
 * 幂等：重复调用没有额外副作用，返回当前行。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { taskCenter } = serverContext();
  const task = taskCenter.get(taskId);
  if (!task || task.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  taskCenter.cancel(taskId);
  return NextResponse.json({ task: taskCenter.get(taskId) ?? task });
}
