/**
 * 命令面板的对象搜索出口，供工作流引导里的快速跳转使用。
 *
 * 边界：查询与分组逻辑在 `lib/server/workflowGuide.ts` 的 `searchWorkflowObjects`，本模块只转发；
 * 不新建存储，也不改任何数据。
 * 被 `apps/web/src/app/api/projects/[projectId]/workflow/workflow.routes.test.ts` 按源码文本扫描：
 * 必须保留 `searchWorkflowObjects` 与 `searchParams.get("q")` 的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { searchWorkflowObjects } from "@/lib/server/workflowGuide";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 在当前项目内按查询串搜索工作流对象。
 *
 * 鉴权与隔离：`requireProject`；每组查询都带 `projectId`，只搜本项目。
 * 输入：query `q`。trim 后不足 2 个字符（与命令面板的最小长度同口径）直接返回空数组，避免单字扫全表。
 * 输出：命中分组数组，每组含 `items` 与 `truncated`；没有命中的分组不出现。
 * 错误：项目不可见 404 `not_found`；搜索抛错时 500 `workflow_search_unavailable`（不暴露内部错误）。
 * 副作用：无，只读。
 */
export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const query = new URL(req.url).searchParams.get("q") ?? "";
    return NextResponse.json(searchWorkflowObjects(serverContext().db, projectId, query.trim()));
  } catch {
    return NextResponse.json({ error: "workflow_search_unavailable" }, { status: 500 });
  }
}
