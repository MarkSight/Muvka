/**
 * 停用素材库条目（软删除）：条目置 `retired`，不可再被新混音选中。
 *
 * 数据通道：素材库页「删除」→ 本路由 → `soundLibraryCommands.retireSoundEntry`。字节不在这里删除：
 * 被已冻结交付引用的媒体版本必须保留，回收交给媒体版本 GC。
 * 隔离：`requireProject`；条目按 `projectId + entryId` 定位，别的项目的条目 404。
 * 成功：`{entry}`；重复删除同样成功（幂等）。已有的素材选择仍指向这条停用条目，由选择解析在使用时跳过。
 * 错误：404 `not_found`。
 */
import { serverContext } from "@/lib/server/context";
import { retireSoundEntry } from "@/lib/server/dataObjects/soundLibraryCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; entryId: string }> },
) {
  const { projectId, entryId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = retireSoundEntry(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    entryId,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ entry: result.value });
}
