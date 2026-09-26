/**
 * 把项目移进回收站（软删除）的入口；只软删，不删文件。
 *
 * 数据通道：项目页 → 本模块 → `projectDeletion.ts` 的 `moveProjectToTrash`（事务内置 `deletedAt`
 * 并取消生产运行，提交后取消 TaskCenter 里的任务）→ 预览统计随响应返回。
 * 边界：彻底清除（purge）与恢复（restore）不在本模块，分别在项目回收站页对应的入口。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { moveProjectToTrash } from "@/lib/server/projectDeletion";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

const TrashBody = z.object({
  /** 以后彻底清除时要删哪几类本地媒体；空数组 = 只清数据库行，不删文件。 */
  mediaKinds: z.array(z.enum(["image", "video", "audio"])).default([]),
});

/**
 * 软删一个项目：置 `deletedAt`、记下待清理的媒体种类、取消该项目所有活动任务。
 *
 * 鉴权与隔离：`requireProject`。它按 `deletedAt = 0` 过滤，所以已在回收站的项目直接 404，
 * 不会重复软删或改写 `purgeMediaKinds`。
 * 输入：body 为 `TrashBody`（本文件内定义，不导出）。
 * 输出：`{ ok: true, preview }`，`preview` 是删除后的统计（每类媒体的引用数、已有文件字节数、
 * 缺失文件数），只作展示，不代表已经删了文件。
 * 错误：项目不可见 404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）。
 * 副作用：写一行 `projects`（`deletedAt` / `purgeMediaKinds` / `updatedAt`）、取消生产运行与任务；
 * 不删文件、不删业务行，因此可恢复。重复调用是 404，不产生第二次写入。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = TrashBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const preview = moveProjectToTrash(db, taskCenter, projectId, parsed.data.mediaKinds);
  return NextResponse.json({ ok: true, preview });
}
