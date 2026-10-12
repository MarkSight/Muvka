/**
 * 从合集移除一集；剩余成员顺序重新连续。只在 preview 状态可改。
 *
 * 隔离：`requireProject`；合集按项目定位。成功：合集快照。
 * 错误：404 `not_found`（合集不存在，或该集不在合集内）；409 `invalid_transition`（合集不在 preview）。
 */
import { serverContext } from "@/lib/server/context";
import { removeCompilationMember } from "@/lib/server/deliveryCompilation";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; compilationId: string; episodeId: string }> },
) {
  const { projectId, compilationId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const result = removeCompilationMember(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    compilationId,
    episodeId,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json(result.value);
}
