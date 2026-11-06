/**
 * 某一集分镜上的待处理参考建议列表（D-806 / D-807）。
 *
 * 鉴权与隔离：`requireProject`；他人项目 404。只读，只返回 `pending` 的建议（已处理与被替代的不返回），
 * 每条带镜头代表帧 URL、拉片标题与分镜当前三字段，供「当前 → 建议」展示。
 * 输入：query `scriptEpisodeId`（必填，缺失 400 `invalid_input`）。输出：`{ suggestions }`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { listPendingSuggestions } from "@/lib/server/referenceBreakdownView";
import { NextResponse } from "next/server";
import { toSuggestionResponse } from "../breakdowns/contract";

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const scriptEpisodeId = new URL(req.url).searchParams.get("scriptEpisodeId")?.trim();
  if (!scriptEpisodeId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  return NextResponse.json({
    suggestions: listPendingSuggestions(db, projectId, scriptEpisodeId).map((suggestion) =>
      toSuggestionResponse(projectId, suggestion),
    ),
  });
}
