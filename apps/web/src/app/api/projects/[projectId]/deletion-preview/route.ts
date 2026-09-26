/**
 * 删除影响预览：项目进回收站或彻底清除之前，统计会被牵连的媒体引用数、字节数与缺失文件数。
 *
 * 鉴权：`requireProject(projectId, { includeDeleted: true })`——已在回收站里的项目也要能预览，
 * 否则用户没法在清除前确认影响。
 * 边界：只看与算，不删任何东西；真正的软删除与 purge 在项目删除入口。
 * 输入：无参数。输出：`ProjectDeletionPreview`，`mode` 由当前 `deletedAt` 推断，只描述现状，
 * 不代表接下来要执行哪种操作。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { previewProjectDeletion } from "@/lib/server/projectDeletion";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 预览删除该项目的影响。
 *
 * 鉴权：项目必须存在且属于当前用户，`includeDeleted` 让回收站里的项目也能查；否则 404。
 * 输出：`{ projectId, mode, deletedAt, media }`，`media` 按 image/video/audio 分三类统计。
 * 副作用：无；纯读。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  return NextResponse.json(previewProjectDeletion(db, projectId));
}
