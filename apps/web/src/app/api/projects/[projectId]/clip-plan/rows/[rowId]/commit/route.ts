/**
 * 把一条片段配方落成一集剧本：片段计划表里的「提交」动作。
 *
 * 数据通道：片段计划表 → 本路由 → `commitClipPlanRow`：写一集 `scriptEpisodes`（正文空、
 * `structured.clipBrief` 存配方），并把该配方行标成 `committed` 回写进
 * `scriptWorkspaces.structured.rows`。
 * 边界：本路由只做鉴权、调命令与错误码翻译；配方合法性、资产归属、集号分配都在命令层。
 * 不变量：一条配方只落一集——配方行自带 `scriptEpisodeId` 时命令层直接返回既有的集，不再建新的。
 * 幂等：是；重复提交返回同一集，状态码从 201 变成 200。
 */
import { serverContext } from "@/lib/server/context";
import { commitClipPlanRow } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/**
 * 提交一条片段配方为剧集。
 *
 * 鉴权：`requireProject`；命令层按 `projectId` 找 clip_plan 工作区，别的项目的 `rowId` 查不到。
 * 输入：无请求体，`rowId` 只在路径里。
 * 输出：201 + `{ episodeId, episode }`（新建）；该配方已提交过时 200 + `reused: true`。
 * 错误：404 `not_found`（没有片段计划工作区、`rowId` 不存在、配方过不了 schema）；409
 * `missing_assets` 并带 `ids`（配方引用的角色/场景资产不在本项目）。
 * 副作用：新增一集剧本行，并按项目场景补连续性默认值；同时回写配方行的提交状态。
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; rowId: string }> },
) {
  const { projectId, rowId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = commitClipPlanRow(serverContext().db, projectId, rowId);
  if (!result.ok) {
    if (result.error === "missing_assets") {
      return NextResponse.json({ error: result.error, ids: result.ids }, { status: 409 });
    }
    return NextResponse.json({ error: result.error }, { status: 404 });
  }
  return NextResponse.json(
    { episodeId: result.episodeId, episode: result.episode },
    { status: result.reused ? 200 : 201 },
  );
}
