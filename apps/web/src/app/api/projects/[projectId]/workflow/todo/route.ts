/**
 * 工作流「下一步」面板的待办查询出口。
 *
 * 边界：待办计算全在 `lib/server/workflowGuide.ts` 的 `computeWorkflowTodo`（只读业务表），本模块
 * 只读会话拿各集的轨道模式再转发。
 * 被 `apps/web/src/app/api/projects/[projectId]/workflow/workflow.routes.test.ts` 按源码文本扫描：
 * 必须保留 `computeWorkflowTodo` 与 `session.trackModeByEpisode` 的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { computeWorkflowTodo, readWorkflowSession } from "@/lib/server/workflowGuide";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 读当前项目的七类待办与整体阶段。
 *
 * 鉴权与隔离：`requireProject`；计算内部按 `projectId` 查业务表。
 * 输入：无。各集的轨道模式取自工作流会话，用来决定哪些缺分镜的待办被 `fast` 模式压掉。
 * 输出：`WorkflowTodoResult`——定长的七类待办（每类含 `count`、样本、被压掉的条数）加整体阶段。
 * 错误：项目不可见 404 `not_found`；计算抛错时 500 `workflow_todo_unavailable`。
 * 副作用：无，只读业务表。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const db = serverContext().db;
    const session = readWorkflowSession(db, projectId);
    return NextResponse.json(computeWorkflowTodo(db, projectId, session.trackModeByEpisode));
  } catch {
    return NextResponse.json({ error: "workflow_todo_unavailable" }, { status: 500 });
  }
}
