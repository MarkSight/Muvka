/**
 * 视频轨列表的读入口与「按分集建轨」入口，制作页的视频轨道面板消费它。
 *
 * 数据通道：`videoTracks` + `videoCandidates` + 两条 join 行（分镜归属、媒体引用）+ 源分镜的
 * `updatedAt`/`videoDesc`/`blocking` → 本模块合并成带来源信息的 track 列表 → 制作面板；
 * 写侧只有 `POST`，委托 `buildEpisodeTracks`。
 * 不变量：GET 在读之前会对指定分集补齐缺失的轨（`buildEpisodeTracks`，幂等），所以面板不需要
 * 额外的「建轨」步骤；`?view=summary` 会跳过候选、join 行与分镜字段，只回轨行本身。
 */
import { serverContext } from "@/lib/server/context";
import { readProjectDeliveryQuality } from "@/lib/server/deliveryQualityReadModel";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { buildEpisodeTracks } from "@/lib/server/trackBuild";
import {
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 读视频轨；可用 `?scriptEpisodeId=` 限定一集，用 `?view=summary` 只读轨行。
 *
 * 鉴权与隔离：`requireProject`；查询带 `projectId`，别家项目的轨不可见。
 * 输入：query 参数（无 schema）。`view=summary` 时跳过候选、分镜归属、引用与分镜来源字段。
 * 输出：`{ tracks, candidates, trackStoryboards, trackReferences, deliveryQuality }`；每条轨附带
 * 源分镜的 `storyboardUpdatedAt`（null = 轨没挂分镜）、`storyboardVideoDesc` 与 `storyboardBlocking`。
 * `storyboardUpdatedAt` 用于把「首帧图在成片之后被重画」的已生成视频标成过期。
 * 错误：项目不可见 404 `not_found`；交付质量读模型出错时按其 code 返回（404 或 400）。
 * 副作用：指定分集时在读之前补建缺失的轨（`buildEpisodeTracks`，幂等，不重排已有轨）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const summary = url.searchParams.get("view") === "summary";

  const { db } = serverContext();
  const deliveryQuality = readProjectDeliveryQuality(db, {
    projectId,
    actor: "user",
    source: "api",
    operationId: newId("op"),
  });
  if (!deliveryQuality.ok) {
    return NextResponse.json(
      { error: deliveryQuality.code },
      { status: deliveryQuality.code === "not_found" ? 404 : 400 },
    );
  }
  // 让轨跟分镜自动保持一致，不需要用户先点一次「建轨」：按分集查询时先补齐还没有轨的分镜。
  // 幂等，而且全部建完后再跑几乎无开销。
  if (scriptEpisodeId) buildEpisodeTracks(db, projectId, scriptEpisodeId);
  const tracks = db
    .select()
    .from(videoTracks)
    .where(
      scriptEpisodeId
        ? and(
            eq(videoTracks.projectId, projectId),
            eq(videoTracks.scriptEpisodeId, scriptEpisodeId),
          )
        : eq(videoTracks.projectId, projectId),
    )
    .orderBy(asc(videoTracks.order))
    .all();
  const trackIds = tracks.map((t) => t.id);

  const candidates = summary
    ? []
    : trackIds.length > 0
      ? db.select().from(videoCandidates).where(inArray(videoCandidates.trackId, trackIds)).all()
      : [];
  const trackStoryboards = summary
    ? []
    : trackIds.length > 0
      ? db
          .select()
          .from(videoTrackStoryboards)
          .where(inArray(videoTrackStoryboards.videoTrackId, trackIds))
          .orderBy(asc(videoTrackStoryboards.order))
          .all()
      : [];
  const trackReferences = summary
    ? []
    : trackIds.length > 0
      ? db
          .select()
          .from(videoTrackReferences)
          .where(inArray(videoTrackReferences.videoTrackId, trackIds))
          .orderBy(asc(videoTrackReferences.order))
          .all()
      : [];

  // 源分镜的最后更新时刻：首帧图在成片之后被重画时，面板据此把已生成的视频标成过期。
  const storyboardIds = [...new Set(tracks.map((t) => t.storyboardId).filter(Boolean))] as string[];
  const storyboardUpdatedAt =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, updatedAt: storyboards.updatedAt })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.updatedAt]),
        )
      : new Map<string, number>();
  const storyboardVideoDesc =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, videoDesc: storyboards.videoDesc })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.videoDesc]),
        )
      : new Map<string, Record<string, unknown>>();
  // 分镜的空间走位（blocking）随轨一起返回，制作面板打开走位编辑器时不用再发一次请求。
  const storyboardBlocking =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, blocking: storyboards.blocking })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.blocking]),
        )
      : new Map<string, Record<string, unknown>>();
  const tracksWithSource = tracks.map((track) => ({
    ...track,
    storyboardUpdatedAt: track.storyboardId
      ? (storyboardUpdatedAt.get(track.storyboardId) ?? null)
      : null,
    storyboardVideoDesc: track.storyboardId
      ? (storyboardVideoDesc.get(track.storyboardId) ?? {})
      : {},
    storyboardBlocking: track.storyboardId
      ? (storyboardBlocking.get(track.storyboardId) ?? {})
      : {},
  }));

  return NextResponse.json({
    tracks: tracksWithSource,
    candidates,
    trackStoryboards,
    trackReferences,
    deliveryQuality: deliveryQuality.value,
  });
}

const PostBody = z.object({
  scriptEpisodeId: z.string(),
});

/**
 * 按分集的分镜建视频轨，一个分镜（一个镜头 → 一段视频）一条轨。
 *
 * 鉴权与隔离：`requireProject`；`buildEpisodeTracks` 内部按 `projectId` 查分镜与既有轨。
 * 输入：body 为 `PostBody`，只有 `scriptEpisodeId`。
 * 输出：`{ trackIds }`，本次新建的轨 id；空数组表示没有需要新建的轨。
 * 错误：404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）。
 * 幂等：已挂接到轨的分镜会跳过（判重键是「分镜 id : 画幅」），重跑只补新增分镜；新轨接在既有轨
 * 之后，不重排已有轨。分集不属于本项目时分镜查不到，`trackIds` 为空且不报错。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PostBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { scriptEpisodeId } = parsed.data;

  const { db } = serverContext();
  const trackIds = buildEpisodeTracks(db, projectId, scriptEpisodeId);
  return NextResponse.json({ trackIds });
}
