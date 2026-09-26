/**
 * 项目工作流视图的只读出口：把场景定义与任务 payload 里的节点元数据合成「工作流现状」。
 *
 * 边界：组合逻辑全在 `lib/server/projectWorkflowView.ts`，本模块只做鉴权与转发。
 * 被 `apps/web/src/lib/server/projectWorkflowView.test.ts` 按源码文本扫描：必须保留
 * `requireProject`、`readProjectWorkflowView` 与 `{ workflow: … }` 的响应形状。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readProjectWorkflowView } from "@/lib/server/projectWorkflowView";
import { NextResponse } from "next/server";

/**
 * 读当前项目的工作流视图。
 *
 * 鉴权与隔离：`requireProject`，只读当前用户的项目。
 * 输入：无。
 * 输出：`{ workflow }`，含场景 id、对象图、阶段图、评审门与按对象实例聚合的任务 id。
 * 错误：项目不可见 404 `not_found`。
 * 副作用：无。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return NextResponse.json({ workflow: readProjectWorkflowView(serverContext().db, projectId) });
}
