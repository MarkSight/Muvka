/**
 * 音频候选的波形峰值（`GET …/media-candidates/[candidateId]/peaks?buckets=N`）。
 *
 * 数据通道：候选文件 → `audioPeaks.getAudioPeaks`（服务端解码、分桶、永久缓存）→ 前端 `WaveformBar` 只按数组绘制。
 * 隔离：`requireProject`；候选按 `projectId` 收窄，别的项目的候选一律 404。
 */
import { AudioPeaksError, getAudioPeaks } from "@/lib/server/audioPeaks";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { mediaCandidates } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 输入：query `buckets`（可选，向上取到 256 / 512 / 1024 / 2048 / 4096 档）。
 * 成功 200：`{ durationMs, buckets, peaks }`；候选文件不可变，响应带不可变缓存头。
 * 错误：404 `not_found`（项目不可见或候选不属于本项目）；409 `candidate_not_ready`（不是音频、未成功或没有文件）；
 * 413 `audio_too_long`；500 `peaks_unavailable`（客户端退回原生音频控件）。
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ projectId: string; candidateId: string }> },
) {
  const { projectId, candidateId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const candidate = serverContext()
    .db.select({
      mediaKind: mediaCandidates.mediaKind,
      state: mediaCandidates.state,
      filePath: mediaCandidates.filePath,
    })
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.id, candidateId), eq(mediaCandidates.projectId, projectId)))
    .get();
  if (!candidate) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (candidate.mediaKind !== "audio" || candidate.state !== "succeeded" || !candidate.filePath) {
    return NextResponse.json({ error: "candidate_not_ready" }, { status: 409 });
  }
  const requested = Number(new URL(req.url).searchParams.get("buckets") ?? Number.NaN);
  try {
    const peaks = await getAudioPeaks({ filePath: candidate.filePath, buckets: requested });
    return NextResponse.json(peaks, {
      headers: { "Cache-Control": "private, max-age=31536000, immutable" },
    });
  } catch (error) {
    if (error instanceof AudioPeaksError && error.code === "audio_too_long") {
      return NextResponse.json({ error: "audio_too_long" }, { status: 413 });
    }
    return NextResponse.json({ error: "peaks_unavailable" }, { status: 500 });
  }
}
