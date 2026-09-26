/**
 * 单集制作聚合的序列化：把一集的作者态行读成一个 JSON 快照，供修订保存点、diff 与恢复使用。
 *
 * 数据通道：`dataObjects/episodeRevisionCommands.ts` 与 `snapshotEpisodeBeforeMutation` →
 * 本模块 → `versionSnapshots.snapshot` 文本。
 *
 * 边界：只序列化作者态（正文、工作区、分镜、视频轨及其关联行）。生成产物路径、候选、任务、
 * 用量、审计与 worker 生命周期字段刻意不进聚合——恢复因此永远不可能把它们复活。
 *
 * 不变量：
 *   1. 每条查询都带 `projectId`，并按 `(业务 order, id)` 排序；快照是文本比对与 diff 的输入，
 *      查询顺序漂移会让同一集的内容被判成「改过」，第二个排序键 id 保证并列时也唯一；
 *   2. 空集合写成 `[]`；父 id 为空时子表查询直接短路（`inArray` 收空数组不是有效 SQL）；
 *   3. `schemaVersion` 计入快照内容，版本升级后新旧快照的 diff 会落进 `opaque`。
 *
 * 同构：解析侧只做形状校验，字段语义校验在恢复流程里做。
 */
import {
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";

/** `versionSnapshots.objectKind` 前缀；完整 kind 是前缀 + 剧集 id，用来聚合同一集的快照。 */
export const EPISODE_REVISION_OBJECT_KIND_PREFIX = "episode_production:";
/** 快照负载的 schema 版本；改 `EpisodeRevisionSnapshot` 形状时必须同步递增。 */
export const EPISODE_REVISION_SCHEMA_VERSION = 1;

/**
 * 一集的作者态快照；除 `schemaVersion` 外每个键对应一个集合，键名与 `COLLECTIONS` 一致。
 * 行统一用 `Record<string, unknown>`：恢复要读历史版本的行，字段集合随版本变化。
 */
export interface EpisodeRevisionSnapshot {
  schemaVersion: number;
  /** `episode` 只有一行：`scriptEpisodes` 的正文与结构化字段。 */
  episode: Record<string, unknown>;
  /** `episodeProductionWorkspaces` 行，按 kind、id 排序。 */
  workspaces: Record<string, unknown>[];
  /** 本集分镜行，按 (order, id) 排序。 */
  storyboards: Record<string, unknown>[];
  /** 分镜的资产关联行，只取本集分镜的。 */
  storyboardAssets: Record<string, unknown>[];
  /** 本集视频轨，按 (order, id) 排序。 */
  videoTracks: Record<string, unknown>[];
  /** 视频轨 → 分镜的关联行。 */
  videoTrackStoryboards: Record<string, unknown>[];
  /** 视频轨引用行（首帧图、参考图、音频）。 */
  videoTrackReferences: Record<string, unknown>[];
  /** 未来版本新增的顶层键：diff 不解释，原样保留。 */
  [opaqueField: string]: unknown;
}

/** 拼出 `versionSnapshots.objectKind`；前缀隔离其他对象类别，避免跨类别撞 id。 */
export function episodeRevisionObjectKind(episodeId: string): string {
  return `${EPISODE_REVISION_OBJECT_KIND_PREFIX}${episodeId}`;
}

/**
 * 读出某集的作者态聚合并序列化成快照；剧集不在该项目时返回 `null`。
 *
 * 只读，可传事务连接：在调用方事务里先序列化、再改作者态，拿到的才是「改动前」的旧值。
 * 行顺序由各查询的 `orderBy` 决定，这是 diff 与文本比对稳定的前提。
 */
export function serializeEpisodeRevision(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
): EpisodeRevisionSnapshot | null {
  const episode = db
    .select({
      id: scriptEpisodes.id,
      episode: scriptEpisodes.episode,
      name: scriptEpisodes.name,
      content: scriptEpisodes.content,
      structured: scriptEpisodes.structured,
    })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return null;

  // 分镜与轨道按 (业务 order, id) 排序：id 是并列时的稳定兜底，顺序漂移会污染 diff。
  const boards = db
    .select({
      id: storyboards.id,
      episode: storyboards.episode,
      sceneNo: storyboards.sceneNo,
      order: storyboards.order,
      durationSec: storyboards.durationSec,
      trackId: storyboards.trackId,
      visualPrompt: storyboards.visualPrompt,
      videoDesc: storyboards.videoDesc,
      relatedAssetIds: storyboards.relatedAssetIds,
      subtitle: storyboards.subtitle,
    })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .orderBy(asc(storyboards.order), asc(storyboards.id))
    .all();
  // 没有分镜就不查关联表：`inArray` 收到空数组生成的 SQL 无效。
  const boardIds = boards.map((row) => row.id);

  const tracks = db
    .select({
      id: videoTracks.id,
      order: videoTracks.order,
      storyboardId: videoTracks.storyboardId,
      prompt: videoTracks.prompt,
      referenceAssetIds: videoTracks.referenceAssetIds,
      durationSec: videoTracks.durationSec,
      model: videoTracks.model,
      aspectRatio: videoTracks.aspectRatio,
      resolution: videoTracks.resolution,
      audioAssetIds: videoTracks.audioAssetIds,
    })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)))
    .orderBy(asc(videoTracks.order), asc(videoTracks.id))
    .all();
  // 同上：没有轨道时三张轨道关联表都跳过。
  const trackIds = tracks.map((row) => row.id);

  return {
    schemaVersion: EPISODE_REVISION_SCHEMA_VERSION,
    episode,
    // 工作区按 kind 再按 id 排序；一个剧集同一 kind 只应有一行。
    workspaces: db
      .select({
        id: episodeProductionWorkspaces.id,
        kind: episodeProductionWorkspaces.kind,
        content: episodeProductionWorkspaces.content,
        structured: episodeProductionWorkspaces.structured,
      })
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        ),
      )
      .orderBy(asc(episodeProductionWorkspaces.kind), asc(episodeProductionWorkspaces.id))
      .all(),
    storyboards: boards,
    storyboardAssets:
      boardIds.length === 0
        ? []
        : db
            .select({
              id: storyboardAssets.id,
              storyboardId: storyboardAssets.storyboardId,
              assetId: storyboardAssets.assetId,
              assetKind: storyboardAssets.assetKind,
              order: storyboardAssets.order,
            })
            .from(storyboardAssets)
            .where(
              and(
                eq(storyboardAssets.projectId, projectId),
                inArray(storyboardAssets.storyboardId, boardIds),
              ),
            )
            .orderBy(asc(storyboardAssets.storyboardId), asc(storyboardAssets.order))
            .all(),
    videoTracks: tracks,
    videoTrackStoryboards:
      trackIds.length === 0
        ? []
        : db
            .select({
              id: videoTrackStoryboards.id,
              videoTrackId: videoTrackStoryboards.videoTrackId,
              storyboardId: videoTrackStoryboards.storyboardId,
              order: videoTrackStoryboards.order,
            })
            .from(videoTrackStoryboards)
            .where(
              and(
                eq(videoTrackStoryboards.projectId, projectId),
                inArray(videoTrackStoryboards.videoTrackId, trackIds),
              ),
            )
            .orderBy(asc(videoTrackStoryboards.videoTrackId), asc(videoTrackStoryboards.order))
            .all(),
    videoTrackReferences:
      trackIds.length === 0
        ? []
        : db
            .select({
              id: videoTrackReferences.id,
              videoTrackId: videoTrackReferences.videoTrackId,
              sourceKind: videoTrackReferences.sourceKind,
              sourceId: videoTrackReferences.sourceId,
              role: videoTrackReferences.role,
              order: videoTrackReferences.order,
            })
            .from(videoTrackReferences)
            .where(
              and(
                eq(videoTrackReferences.projectId, projectId),
                inArray(videoTrackReferences.videoTrackId, trackIds),
              ),
            )
            .orderBy(asc(videoTrackReferences.videoTrackId), asc(videoTrackReferences.order))
            .all(),
  };
}

/**
 * 解析存储的快照文本；读不出来时返回 `null`（JSON 坏了、缺 `episode`、六个集合有一个不是
 * 数组）。
 *
 * 只做形状校验，不看 `schemaVersion`、不校验字段语义；语义与引用闭合由恢复流程检查。
 */
export function parseEpisodeRevisionSnapshot(value: string): EpisodeRevisionSnapshot | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !parsed.episode) return null;
    for (const field of [
      "workspaces",
      "storyboards",
      "storyboardAssets",
      "videoTracks",
      "videoTrackStoryboards",
      "videoTrackReferences",
    ]) {
      // 六个集合缺一不可：任一项不是数组，这串 JSON 就不是本模块写的快照。
      if (!Array.isArray(parsed[field])) return null;
    }
    return parsed as EpisodeRevisionSnapshot;
  } catch {
    return null;
  }
}
