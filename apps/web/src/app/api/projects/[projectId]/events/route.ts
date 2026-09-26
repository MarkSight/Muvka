/**
 * 章节事件的故事顺序列表：小说页的时间线与事件列表数据源（`app/p/[projectId]/novel/page.tsx`）。
 *
 * 鉴权：`requireProject`，不可见即 404；读取由 `selectChapterEventsInStoryOrder` 按项目过滤。
 * 输入：无参数。输出：`{ events }`，排序为（章序号, 章内 `order`, 事件 id）——第三个键是并列 `order`
 * 的兜底，保证同一份数据每次读出的顺序一致。
 * 边界：只读；排序维护与写入规则都在 `novelOrdering`，本路由不参与。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { selectChapterEventsInStoryOrder } from "@/lib/server/novelOrdering";
import { NextResponse } from "next/server";

/**
 * 列出本项目的章节事件。
 *
 * 鉴权：`requireProject`，项目不可见 404；项目 id 就是隔离边界。
 * 输出：`{ events }`；只读，无副作用。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = selectChapterEventsInStoryOrder(db, projectId);
  return NextResponse.json({ events: rows });
}
