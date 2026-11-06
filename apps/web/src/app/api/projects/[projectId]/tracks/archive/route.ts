/**
 * 制作页「批量下载」的 ZIP 打包出口：把选中/整集的已完成视频镜头按拍摄顺序流式打成一个压缩包。
 *
 * 数据通道：`videoTracks` + `videoCandidates` 行 → `planTrackArchive` 选片并命名 → 本模块逐条过
 * `resolveLocalMedia` 校验 → `createZipStream` 流式响应，不落临时文件。
 * 与 `trackArchiveSelection.ts` 同一口径：选片规则（选中候选优先、唯一成功候选回退、多候选不猜）都在
 * 那边，本模块只做筛选、校验与响应。
 * 被 `apps/web/src/lib/server/trackArchiveSelection.test.ts` 按源码文本扫描：项目/分集/轨 id 的过滤顺序、
 * `resolveLocalMedia` 调用形态与 `"Content-Type": "application/zip"` 响应必须保持。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { resolveLocalMedia } from "@/lib/server/localMediaResolve";
import { allowedMediaRoots } from "@/lib/server/storage";
import { planTrackArchive } from "@/lib/server/trackArchiveSelection";
import { type ZipEntry, createZipStream, planZipEntries } from "@/lib/server/zipArchive";
import { scriptEpisodes, videoCandidates, videoTracks } from "@muvka/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 下载一个项目里已完成的视频镜头，打成一个 ZIP。
 *
 * 鉴权与隔离：`requireProject`。范围由 `?scriptEpisodeId=` 和/或 `?trackIds=a,b,c` 圈定，两个条件都与
 * 项目取交集，别家项目的 id 会被自然排除，不泄露存在性。
 * 输入：query 参数，无 schema。
 * 输出：200 的 ZIP 流。`X-Archive-Entry-Count` 是真正打包的文件数，`X-Archive-Skipped` 是跳过数
 * （没选出候选的轨 + 路径校验失败的候选之和）；条目名形如 `EP03-01.mp4`，无分集时前缀是 `video`。
 * 错误：项目不可见 404 `not_found`；筛选后没有轨、或所有路径都校验失败时 404 `no_media`。
 * 单个候选路径校验不过（provider 留下的远端 URL、用户删掉的文件）只跳过，不让整单失败——少一个
 * 镜头不该让另外二十个也拿不到。
 * 副作用：无，只读数据库与本地文件，不建任务。
 * 用 GET 而不是 POST：浏览器把响应直接流到磁盘，不在页面里缓存 blob。
 * @see docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md（D-011）
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const requestedIds = (url.searchParams.get("trackIds") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  const { db } = serverContext();
  const scope = [eq(videoTracks.projectId, projectId)];
  if (scriptEpisodeId) scope.push(eq(videoTracks.scriptEpisodeId, scriptEpisodeId));
  if (requestedIds.length > 0) scope.push(inArray(videoTracks.id, requestedIds));
  const tracks = db
    .select()
    .from(videoTracks)
    .where(and(...scope))
    .orderBy(asc(videoTracks.order))
    .all();
  if (tracks.length === 0) return NextResponse.json({ error: "no_media" }, { status: 404 });

  const candidates = db
    .select()
    .from(videoCandidates)
    .where(
      inArray(
        videoCandidates.trackId,
        tracks.map((track) => track.id),
      ),
    )
    .all();

  const episode = scriptEpisodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
        .get()
    : undefined;
  const episodeLabel = episode ? `EP${String(episode.episode).padStart(2, "0")}` : "video";

  const plan = planTrackArchive({
    tracks: tracks.map((track) => ({
      id: track.id,
      order: track.order,
      selectedCandidateId: track.selectedCandidateId,
      state: track.state,
    })),
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      trackId: candidate.trackId,
      filePath: candidate.filePath,
      state: candidate.state,
      createdAt: candidate.createdAt,
    })),
    episodeLabel,
  });

  const roots = allowedMediaRoots(db);
  const readable: ZipEntry[] = [];
  let skipped = plan.skippedTrackIds.length;
  for (const entry of plan.entries) {
    const resolved = resolveLocalMedia(entry.filePath, roots, projectId);
    if (!resolved) {
      skipped += 1;
      continue;
    }
    readable.push({
      name: entry.name,
      size: resolved.size,
      mtimeMs: resolved.mtimeMs,
      source: { kind: "file", path: resolved.path },
    });
  }
  if (readable.length === 0) {
    return NextResponse.json({ error: "no_media" }, { status: 404 });
  }

  const filename = `${episodeLabel}-videos.zip`;
  return new NextResponse(createZipStream(planZipEntries(readable)), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
      "X-Archive-Entry-Count": String(readable.length),
      "X-Archive-Skipped": String(skipped),
    },
  });
}
