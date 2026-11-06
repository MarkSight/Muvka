/**
 * 配音剪辑器的源视图（`GET …/storyboards/[storyboardId]/audio-edit-source?candidateId=`，D-1220）。
 *
 * 数据通道：候选 + 句轴 → `loadAudioEditSourceView` → 剪辑器；本层只做项目归属与错误码映射。
 * 隔离：`requireProject`；分镜与候选都按 `projectId` 收窄，别的项目一律 404。
 */
import { AudioEditError, loadAudioEditSourceView } from "@/lib/server/audioEditWorker";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { storyboards } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 输入：query `candidateId`（必填，源预混或整段音频候选）。
 * 成功 200：`AudioEditSourceView`；错误：400 `invalid_input`；404 `not_found`；
 * 409 `audio_edit_source_not_ready`；413 `audio_too_long`。
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ projectId: string; storyboardId: string }> },
) {
  const { projectId, storyboardId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const candidateId = new URL(req.url).searchParams.get("candidateId");
  if (!candidateId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const shot = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (!shot) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    return NextResponse.json(
      await loadAudioEditSourceView(db, projectId, storyboardId, candidateId),
    );
  } catch (error) {
    if (error instanceof AudioEditError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}
