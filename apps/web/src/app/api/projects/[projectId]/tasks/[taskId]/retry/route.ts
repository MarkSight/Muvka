/**
 * 任务重试入口，任务中心列表上的「重试」按钮用它。
 *
 * 边界：重试本身、以及重试前的模型校正都在 `lib/server/taskRetry.ts`；本层只做项目归属检查。
 * 鉴权与隔离：`requireProject`；任务行再按 `projectId` 比对，跨项目任务按 404 处理。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { retryTaskWithCurrentModel } from "@/lib/server/taskRetry";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

/**
 * 重排一条失败的任务。
 *
 * 输入：没有 body；`taskId` 取自路径。
 * 输出：`{task}`，任务中心返回的当前行。
 * 错误：404 `not_found`（项目不可见，或任务不存在/不属于本项目）。
 * 副作用：文本任务一律改用当前默认文本模型（旧引用可能已失效），非文本任务只在缺 `model` 时补默认；
 * 模型确实变化时会直接改任务行的 `model` 列。只有 `failed` 的任务会被重排，其余状态原样返回。
 * 幂等：只有 `failed` 的行会被重排，重排后状态变 `pending`，紧接着重复调用是空操作；
 * 每真正重排一次 `retryCount` 加一，计入 `maxRetries`。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const task = taskCenter.get(taskId);
  if (!task || task.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ task: retryTaskWithCurrentModel(db, taskCenter, taskId) });
}
