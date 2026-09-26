/**
 * 项目各阶段的内容量统计，供 Agent 控制台把「哪些阶段已经开工」标出来。
 *
 * 边界：只数行数，不返回内容；`tasks` 取任务中心的内存列表，其余五个键各查一次本项目的行数。
 * 数据通道：`countKey` 定义在 `lib/scenarios/catalog.ts` 的 `OverviewCountKey`，本路由的键必须与它一一对应。
 * 鉴权与隔离：`requireProject`，五个计数查询都带 `projectId`，跨项目不会串数。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  assets,
  chapters,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboards,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 读阶段计数。
 *
 * 输出 `{counts}`，键固定为 `chapters` / `scriptEpisodes` / `storyboards` / `canvases` / `assets` /
 * `tasks`；`canvases` 只数 `kind = "infinite_canvas"` 的剧集工作区，不是全部工作区行。
 * 副作用：无；纯聚合读。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();

  const counts = {
    chapters: db
      .select({ id: chapters.id })
      .from(chapters)
      .where(eq(chapters.projectId, projectId))
      .all().length,
    scriptEpisodes: db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, projectId))
      .all().length,
    storyboards: db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(eq(storyboards.projectId, projectId))
      .all().length,
    canvases: db
      .select({ id: episodeProductionWorkspaces.id })
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          eq(episodeProductionWorkspaces.kind, "infinite_canvas"),
        ),
      )
      .all().length,
    assets: db.select({ id: assets.id }).from(assets).where(eq(assets.projectId, projectId)).all()
      .length,
    tasks: taskCenter.list(projectId).length,
  };

  return NextResponse.json({ counts });
}
