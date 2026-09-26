/**
 * 把剧集层之前的老数据一次性转换到剧集模型；由启动后台预热
 * （`apps/web/src/lib/server/backgroundWarmup.ts`）在每次进程启动后跑一次。
 *
 * 全部步骤只补缺口，不覆盖已有内容，所以重复执行也安全：已有剧集的项目不再解析老剧本工作区，
 * 已建 join 行的目标不再补写。每一步各自开一个事务（`.immediate()` = `BEGIN IMMEDIATE`，
 * 一开始就取写锁，避免读后升级写锁时的竞争），单行失败只回滚该行。
 *
 * `script_workspaces` 的老行在转换后删除，`relatedScriptIds` 等 JSON 数组仍保留在业务行上，
 * 由 join 表逐步取代（见 `schema.ts` 的 `Legacy:` 说明）。
 */
import { newId, now, parseScriptItems } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { MarkArtLandDb } from "./client.js";
import {
  assets,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "./schema.js";

/**
 * 一次数据迁移的入口：按固定顺序执行转换与回填。
 *
 * 顺序不能换——先建出 `script_episodes`，后两步的剧集归属回填才有目标行可匹配。
 * 幂等；不删除业务行（只有 `script` 工作区在转换后被删）。
 * 后台预热用 `serverWarmup.runOnce` 包住，同一进程只执行一次。
 */
export function migrateLegacyEpisodeData(db: MarkArtLandDb): void {
  convertScriptWorkspaces(db);
  backfillStoryboardEpisodes(db);
  backfillStoryboardAssets(db);
  backfillTrackEpisodesAndJoins(db);
  backfillScriptEpisodeAssets(db);
}

/**
 * 把老 `script_workspaces(kind="script")` 行解析成 `script_episodes`，然后删除该工作区行。
 *
 * 只有项目当前没有任何剧集时才解析，避免把已有剧集的项目又写一遍；
 * 内容按 `<scriptItem>` 切分，没有标签时整篇作为 EP1、名字用 "EP01"（老文档的默认命名）。
 * 空内容的工作区不建剧集，但仍会被删除。
 */
function convertScriptWorkspaces(db: MarkArtLandDb): void {
  const legacyRows = db
    .select()
    .from(scriptWorkspaces)
    .where(eq(scriptWorkspaces.kind, "script"))
    .all();
  for (const row of legacyRows) {
    db.$client
      .transaction(() => {
        const timestamp = now();
        if (row.content.trim().length > 0) {
          const existing = db
            .select({ id: scriptEpisodes.id })
            .from(scriptEpisodes)
            .where(eq(scriptEpisodes.projectId, row.projectId))
            .all();
          if (existing.length === 0) {
            const items = parseScriptItems(row.content);
            const episodes =
              items.length > 0
                ? items.map((item, i) => ({
                    episode: item.episode ?? i + 1,
                    name: item.name,
                    content: item.content,
                  }))
                : [{ episode: 1, name: "EP01", content: row.content }];
            for (const ep of episodes) {
              db.insert(scriptEpisodes)
                .values({
                  id: newId("sep"),
                  projectId: row.projectId,
                  episode: ep.episode,
                  name: ep.name,
                  content: ep.content,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
                .run();
            }
          }
        }
        db.delete(scriptWorkspaces).where(eq(scriptWorkspaces.id, row.id)).run();
      })
      .immediate();
  }
}

/**
 * 给还没有 `scriptEpisodeId` 的分镜补归属：按 `(projectId, episode)` 匹配剧集。
 *
 * `episode` 只是展示序号，匹配不到时留 NULL，不猜测、不新建剧集。
 */
function backfillStoryboardEpisodes(db: MarkArtLandDb): void {
  const orphans = db
    .select({ id: storyboards.id, projectId: storyboards.projectId, episode: storyboards.episode })
    .from(storyboards)
    .where(isNull(storyboards.scriptEpisodeId))
    .all();
  for (const row of orphans) {
    db.$client
      .transaction(() => {
        const ep = db
          .select({ id: scriptEpisodes.id })
          .from(scriptEpisodes)
          .where(
            and(
              eq(scriptEpisodes.projectId, row.projectId),
              eq(scriptEpisodes.episode, row.episode),
            ),
          )
          .get();
        if (ep) {
          db.update(storyboards)
            .set({ scriptEpisodeId: ep.id })
            .where(eq(storyboards.id, row.id))
            .run();
        }
      })
      .immediate();
  }
}

/**
 * 把分镜的 `relatedAssetIds` JSON 数组搬进 `storyboard_assets` join 表，保持数组顺序。
 *
 * 数组为空或该分镜已经有 join 行时跳过，不重复补写。
 */
function backfillStoryboardAssets(db: MarkArtLandDb): void {
  const rows = db
    .select({
      id: storyboards.id,
      projectId: storyboards.projectId,
      relatedAssetIds: storyboards.relatedAssetIds,
    })
    .from(storyboards)
    .all();
  for (const row of rows) {
    if (row.relatedAssetIds.length === 0) continue;
    const linked = db
      .select({ id: storyboardAssets.id })
      .from(storyboardAssets)
      .where(eq(storyboardAssets.storyboardId, row.id))
      .all();
    if (linked.length > 0) continue;
    db.$client
      .transaction(() => {
        for (const [order, assetId] of row.relatedAssetIds.entries()) {
          db.insert(storyboardAssets)
            .values({
              id: newId("sba"),
              projectId: row.projectId,
              storyboardId: row.id,
              assetId,
              order,
            })
            .onConflictDoNothing()
            .run();
        }
      })
      .immediate();
  }
}

/**
 * 回填视频轨的剧集归属、分镜 join 行与参考 join 行。
 *
 * 剧集归属来自 legacy 的一对一分镜指针；join 行只在目标分镜仍存在时建——
 * `storyboardId` 是普通文本列（无外键），别处删除分镜后可能悬空，直接建行会撞 join 表外键。
 * 参考 join 行来自 `referenceAssetIds` / `audioAssetIds`，已有 join 行时整段跳过。
 */
function backfillTrackEpisodesAndJoins(db: MarkArtLandDb): void {
  const tracks = db.select().from(videoTracks).all();
  for (const track of tracks) {
    db.$client
      .transaction(() => {
        // 剧集归属走 legacy 的单分镜指针
        if (!track.scriptEpisodeId && track.storyboardId) {
          const sb = db
            .select({ scriptEpisodeId: storyboards.scriptEpisodeId })
            .from(storyboards)
            .where(eq(storyboards.id, track.storyboardId))
            .get();
          if (sb?.scriptEpisodeId) {
            db.update(videoTracks)
              .set({ scriptEpisodeId: sb.scriptEpisodeId })
              .where(eq(videoTracks.id, track.id))
              .run();
          }
        }
        // 一对一分镜指针是普通文本列（无外键），分镜在别处被删（如重复槽位修复）后会悬空；
        // 只有目标行还在时才建 join 行，否则插入会撞 join 表外键。
        const linkedStoryboard =
          track.storyboardId &&
          db
            .select({ id: storyboards.id })
            .from(storyboards)
            .where(eq(storyboards.id, track.storyboardId))
            .get();
        if (track.storyboardId && linkedStoryboard) {
          const member = db
            .select({ id: videoTrackStoryboards.id })
            .from(videoTrackStoryboards)
            .where(eq(videoTrackStoryboards.videoTrackId, track.id))
            .get();
          if (!member) {
            db.insert(videoTrackStoryboards)
              .values({
                id: newId("vts"),
                projectId: track.projectId,
                videoTrackId: track.id,
                storyboardId: track.storyboardId,
                order: 0,
              })
              .onConflictDoNothing()
              .run();
          }
        }
        // 参考 join 行由 legacy JSON 数组补齐：图片按 reference_image、音频按 audio，序号沿用数组下标。
        const existingRefs = db
          .select({ id: videoTrackReferences.id })
          .from(videoTrackReferences)
          .where(eq(videoTrackReferences.videoTrackId, track.id))
          .all();
        if (existingRefs.length === 0) {
          for (const [order, assetId] of track.referenceAssetIds.entries()) {
            db.insert(videoTrackReferences)
              .values({
                id: newId("vtr"),
                projectId: track.projectId,
                videoTrackId: track.id,
                sourceKind: "asset",
                sourceId: assetId,
                role: "reference_image",
                order,
              })
              .onConflictDoNothing()
              .run();
          }
          for (const [order, audioId] of track.audioAssetIds.entries()) {
            db.insert(videoTrackReferences)
              .values({
                id: newId("vtr"),
                projectId: track.projectId,
                videoTrackId: track.id,
                sourceKind: "audio",
                sourceId: audioId,
                role: "audio",
                order,
              })
              .onConflictDoNothing()
              .run();
          }
        }
      })
      .immediate();
  }
}

/**
 * 把资产的 `relatedScriptIds` 数组搬进 `script_episode_assets` join 表。
 *
 * 老数组里可能有早已不存在、或属于别的项目（重复/历史遗留）的 id；
 * 只登记能解析成本项目真实剧集的条目，其余静默跳过。
 */
function backfillScriptEpisodeAssets(db: MarkArtLandDb): void {
  const rows = db
    .select({
      id: assets.id,
      projectId: assets.projectId,
      relatedScriptIds: assets.relatedScriptIds,
    })
    .from(assets)
    .all();
  for (const row of rows) {
    db.$client
      .transaction(() => {
        for (const scriptId of row.relatedScriptIds) {
          // 老数组可能存着从未落库的 id：只有能解析到真实剧集的条目才登记。
          const ep = db
            .select({ id: scriptEpisodes.id })
            .from(scriptEpisodes)
            .where(
              and(eq(scriptEpisodes.id, scriptId), eq(scriptEpisodes.projectId, row.projectId)),
            )
            .get();
          if (!ep) continue;
          db.insert(scriptEpisodeAssets)
            .values({
              id: newId("sea"),
              projectId: row.projectId,
              scriptEpisodeId: ep.id,
              assetId: row.id,
              createdAt: now(),
            })
            .onConflictDoNothing()
            .run();
        }
      })
      .immediate();
  }
}
