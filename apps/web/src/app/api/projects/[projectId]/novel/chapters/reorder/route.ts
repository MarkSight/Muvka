/**
 * 章节重排：把小说页拖拽后的新顺序写回 `chapters.index`。
 *
 * 数据通道：章节列表拖拽 → 本路由 → `narrativeCommands.reorderNovelChapters`；写入分两趟（先把 `index`
 * 全部置成负数腾位置，再写回非负值），否则中途会撞上「小说 + 序号」唯一索引。
 * 边界：本路由只校验 body 形状、翻译异常；数量与归属校验都在命令层。
 * 不变量：必须一次给出该小说的全部章节 id——少给、多给或混入别的小说/未知 id 一律失败，不做部分重排。
 * 错误传递：命令层用 `Error.message` 传 code（不是 `DomainFailure`），所以这里按字符串比较。
 */
import { serverContext } from "@/lib/server/context";
import { reorderNovelChapters } from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 重排请求体：`orderedChapterIds` 是同一本小说的全部章节 id，按新顺序排列。 */
const Body = z.object({ orderedChapterIds: z.array(z.string()) });

/**
 * 保存章节的新顺序。
 *
 * 鉴权：`requireProject`，不可见即 404；命令层再按小说与项目校验归属。
 * 输入：`Body`。输出：`{ orderedChapterIds }`，落库的顺序原样回显。
 * 错误：400 `invalid_payload`（body 不过 schema）、400 `count_mismatch`（id 数量与该小说章节数不符）、
 * 400 `unknown_chapter`（含未知或跨小说的 id）。
 * 副作用：在一个事务里重写全部受影响章节的 `index`；不产任务、不动正文。
 * 幂等：是，同一份顺序重复提交结果一致。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }

  try {
    const { db } = serverContext();
    const orderedChapterIds = reorderNovelChapters(db, projectId, parsed.data.orderedChapterIds);
    return NextResponse.json({ orderedChapterIds });
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error);
    if (code === "count_mismatch" || code === "unknown_chapter") {
      return NextResponse.json({ error: code }, { status: 400 });
    }
    throw error;
  }
}
