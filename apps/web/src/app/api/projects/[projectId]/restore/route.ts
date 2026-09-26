/**
 * 回收站项目的恢复入口，把项目从删除态拉回可用态。
 *
 * 边界：只恢复数据库行的可见性，不恢复删除时可能已清掉的媒体文件；删除与恢复的 owner 都是
 * `lib/server/projectDeletion.ts`，本层不拼删除状态。
 * 鉴权与隔离：`requireProject` 传 `includeDeleted: true`——这是少数几个必须能看到已删项目的入口之一；
 * 归属仍按当前用户校验，因此别人的回收站项目拿不到。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { restoreProject } from "@/lib/server/projectDeletion";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 把项目移出回收站。
 *
 * 输出：`{ok: true}`（`restoreProject` 的返回原样透出），没有别的字段。
 * 错误：404 `not_found`——项目不可见，或项目本来就不在回收站（`deletedAt === 0`）：对未删除的项目调用
 * 恢复也算 404，避免把「重复恢复」和「不存在」分开暴露。
 * 副作用：清空 `deletedAt` 与软删除时记下的 `purgeMediaKinds`，并刷新 `updatedAt`。
 * 幂等：第一次调用后就变成「不是删除态」，再调返回 404。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project || project.deletedAt === 0) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  return NextResponse.json(restoreProject(db, projectId));
}
