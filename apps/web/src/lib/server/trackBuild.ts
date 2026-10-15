/**
 * 把分集的分镜表投影成视频轨：一行分镜按每个目标画幅各建一条轨。
 *
 * 数据通道：分镜表（`storyboards`）与方案的画幅（`scriptEpisodes.structured.clipBrief`）→ 本模块 →
 * 一行 `videoTracks` 加一行 `videoTrackStoryboards`。
 * 边界：只插入，不改也不删已存在的轨；不调 provider、不排任务。
 *
 * 不变量：
 *   1. 幂等：`(分镜 id, 画幅)` 已挂过轨的分镜跳过，重跑只补新分镜，新轨的 `order` 排在既有轨之后；
 *   2. 分镜 → 轨投影的唯一事实来源：分镜落库时立刻跑一次让轨「马上可用」，读轨前再对账一次，没有手动建轨步骤；
 *   3. 两条插入在同一调用内依次执行；需要原子性的调用方（如分镜写入路径）要自己传事务句柄进来。
 *
 * 画幅（D-019）：取值来自 `ClipBrief.aspects`，域为 `"16:9" | "9:16" | "1:1" | "4:3" | "3:4"`，
 * 默认 `["16:9", "9:16"]`；没有 `clipBrief`（非推广项目）时建一条不带画幅的轨，
 * 由 `resolveTrackAspect` 事后按「轨 → 项目 → 默认」回退。
 */
import {
  type DbTransaction,
  type MarkArtLandDb,
  projects,
  scriptEpisodes,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { ClipBriefSchema, newId, normalizeResolution, now } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";

/**
 * 建轨并返回新建的轨 id；分镜顺序按 `order` 升序，轨的 `order` 从既有轨之后接着排。
 *
 * 已有的轨和已挂接的分镜都不动：重跑只会为新增分镜（或新增画幅）建轨。返回空数组表示
 * 这次没有需要新建的轨（分集没有分镜，或全部分镜都已挂接）。
 */
export function buildEpisodeTracks(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
  scriptEpisodeId: string,
): string[] {
  const rows = db
    .select()
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(storyboards.order))
    .all();
  if (rows.length === 0) return [];

  const episode = db
    .select({ structured: scriptEpisodes.structured })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.id, scriptEpisodeId), eq(scriptEpisodes.projectId, projectId)))
    .get();
  const clipBrief = ClipBriefSchema.safeParse(
    episode?.structured && typeof episode.structured === "object"
      ? (episode.structured as { clipBrief?: unknown }).clipBrief
      : undefined,
  );
  const aspects: Array<string | null> = clipBrief.success ? clipBrief.data.aspects : [null];
  const project = db
    .select({ imageQuality: projects.imageQuality })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const resolution = clipBrief.success ? normalizeResolution(project?.imageQuality) : null;

  // 幂等键是「分镜 id : 画幅」，不带画幅的旧轨用空串占位——同一个分镜在不同画幅下各算一条待建轨。
  const existingTracks = db
    .select({ id: videoTracks.id, order: videoTracks.order, aspect: videoTracks.aspectRatio })
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
    )
    .all();
  const existingTrackIds = existingTracks.map((track) => track.id);
  const trackedStoryboardAspectKeys = new Set<string>();
  if (existingTrackIds.length > 0) {
    const trackAspects = new Map(existingTracks.map((track) => [track.id, track.aspect] as const));
    const memberships = db
      .select({
        storyboardId: videoTrackStoryboards.storyboardId,
        videoTrackId: videoTrackStoryboards.videoTrackId,
      })
      .from(videoTrackStoryboards)
      .where(inArray(videoTrackStoryboards.videoTrackId, existingTrackIds))
      .all();
    for (const membership of memberships) {
      trackedStoryboardAspectKeys.add(
        `${membership.storyboardId}:${trackAspects.get(membership.videoTrackId) ?? ""}`,
      );
    }
  }

  // 新轨从既有最大 order 之后接着排，保证列表顺序稳定（不重排已有轨）。
  let order = existingTracks.reduce((max, t) => Math.max(max, t.order + 1), 0);
  const timestamp = now();
  const trackIds: string[] = [];
  for (const row of rows) {
    for (const aspect of aspects) {
      const key = `${row.id}:${aspect ?? ""}`;
      if (trackedStoryboardAspectKeys.has(key)) continue;
      const trackId = newId("trk");
      db.insert(videoTracks)
        .values({
          id: trackId,
          projectId,
          scriptEpisodeId,
          order: order++,
          storyboardId: row.id,
          // 分镜没给出正时长时回退 5 秒，只作轨上的默认时长记录；不决定生成时长。
          durationSec: row.durationSec > 0 ? row.durationSec : 5,
          storyboardImagePath: row.imagePath,
          ...(aspect ? { aspectRatio: aspect, resolution } : {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      db.insert(videoTrackStoryboards)
        .values({
          id: newId("vts"),
          projectId,
          videoTrackId: trackId,
          storyboardId: row.id,
          order: 0,
        })
        .onConflictDoNothing()
        .run();
      trackedStoryboardAspectKeys.add(key);
      trackIds.push(trackId);
    }
  }

  return trackIds;
}

/**
 * 分集是否已经有轨。
 *
 * `promoBatchOrchestrator` 在投影之后立刻用它兜底：投影没产出任何轨就抛
 * `promo_storyboard_tracks_missing`，让批次失败而不是继续跑空的分镜。
 */
export function hasEpisodeTracks(
  db: MarkArtLandDb,
  projectId: string,
  scriptEpisodeId: string,
): boolean {
  return (
    db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(
        and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
      )
      .get() !== undefined
  );
}
