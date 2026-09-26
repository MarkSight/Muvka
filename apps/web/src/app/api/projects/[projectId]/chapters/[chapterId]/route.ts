/**
 * 单章详情：返回一行章节的全部列，含正文与写作/抽事件状态。
 *
 * 鉴权：`requireProject`；再按 id + projectId 查行——别的项目的 id 与不存在的 id 都返回 404，
 * 刻意不区分，避免泄露他人项目里有哪些章。
 * 边界：只读，不写状态、不产任务；正文的写入入口在 novel/chapters/write 与 agent。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 读一章的完整行。
 *
 * 鉴权：`requireProject`，项目不可见即 404；章节不属于本项目同样 404。
 * 输入：路径参数 `projectId` + `chapterId`。
 * 输出：`{ chapter }`，直接给 `chapters` 表的整行，不做字段投影。
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; chapterId: string }> },
) {
  const { projectId, chapterId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const chapter = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ chapter });
}
