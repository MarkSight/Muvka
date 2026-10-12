/**
 * 改音色的影响面：该角色已合成配音的镜头里有多少句台词会因换绑 / 解绑 / 解锁而过期。
 *
 * 数据通道：音色确认框 → 本路由 → 读分镜 `video_desc.dialogue[]`（只读）。口径：只数 `audioPath` 非空
 * （已合成配音）的镜头，台词按 `characterAssetId` 归属；还没配音的镜头不受影响，不计入。
 * 隔离：`requireProject`；角色按 `projectId + assetId` 定位，别的项目 404。
 * 成功：`{lineCount, shotCount}`。错误：404 `not_found`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { assets, storyboards } from "@markartland/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const asset = db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let lineCount = 0;
  let shotCount = 0;
  const rows = db
    .select({ videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), isNotNull(storyboards.audioPath)))
    .all();
  for (const row of rows) {
    const dialogue = (row.videoDesc as { dialogue?: unknown } | null)?.dialogue;
    if (!Array.isArray(dialogue)) continue;
    const own = dialogue.filter(
      (entry) => (entry as { characterAssetId?: unknown })?.characterAssetId === assetId,
    ).length;
    if (own > 0) {
      lineCount += own;
      shotCount += 1;
    }
  }
  return NextResponse.json({ lineCount, shotCount });
}
