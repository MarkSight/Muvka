/**
 * 章节列表：给小说页与 agent 提供本项目全部章的摘要，顺序固定为故事顺序。
 *
 * 鉴权：`requireProject`；查询带 `projectId` 条件（D-024 的隔离边界）。
 * 输入：查询参数 `view=summary` 时省略正文 `content`，其余取值都带正文。
 * 输出：`{ chapters }`，按 `index` 升序，只投影列表用到的列。
 * 边界：只读；正文的编辑与写作状态推进在 novel/chapters write 路由与 worker。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 列出本项目的章节。
 *
 * 鉴权：`requireProject`，不可见即 404。
 * 输入：`?view=summary` 走摘要（不含正文），其他值走全文。
 * 输出：`{ chapters }`；只读，无副作用。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const includeContent = new URL(req.url).searchParams.get("view") !== "summary";
  const { db } = serverContext();
  const rows = db
    .select({
      id: chapters.id,
      index: chapters.index,
      title: chapters.title,
      ...(includeContent ? { content: chapters.content } : {}),
      outline: chapters.outline,
      summary: chapters.summary,
      wordCount: chapters.wordCount,
      writeState: chapters.writeState,
      writeError: chapters.writeError,
      eventState: chapters.eventState,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.index))
    .all();
  return NextResponse.json({ chapters: rows });
}
