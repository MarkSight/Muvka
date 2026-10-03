/**
 * 资产（含派生资产）被谁引用的反查。
 *
 * 纯只读聚合：以三张权威关系表（`scriptEpisodeAssets`、`storyboardAssets`、`videoTrackReferences`）
 * 为准，按剧集分组返回。不写库，也不改输入。
 * 不变量：
 *   1. 判定顺序固定：dangling → unlinked_episode → cross_project → active。
 *   2. 目标资产、join 行、引用实体与分组剧集都限制在当前用户未删除的项目中；同用户跨项目引用
 *      仍返回 `cross_project`，外部账户不能通过存在性、标题或悬空占位泄露。
 *   3. 目标资产不存在时返回 `found: false`，与「存在但没有引用」区分开。
 * 命名注意：join 行来自哪张表用 `source` 表示，与「来源资产」无关。
 */

import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";

/**
 * 引用状态：`active` 同项目正常引用；`cross_project` join 行在别的项目；`dangling` join 行还在但
 * 被指向的剧集/分镜/轨道已不存在；`unlinked_episode` 分镜或轨道本身没有挂剧集。
 */
export type AssetReferenceStatus = "active" | "cross_project" | "dangling" | "unlinked_episode";

/** join 行来自哪张关系表；对应剧集、分镜、视频轨三种挂接方式。 */
export type AssetReferenceSource = "episode" | "storyboard" | "video_track";

/** 一条引用记录：join 行信息、四态判定、被引用目标与展示名。 */
export interface AssetReferenceItem {
  /** join 行 id（三张关系表各自的主键）。 */
  joinId: string;
  source: AssetReferenceSource;
  status: AssetReferenceStatus;
  /** 被引用的资产 id。 */
  targetId: string;
  targetKind: "asset" | "derived_asset";
  /** 归到的剧集；null 表示这条引用没有剧集上下文。 */
  scriptEpisodeId: string | null;
  /** 剧集号，用于显示；null 表示剧集行缺失或没有剧集。 */
  episodeNumber: number | null;
  /** 分镜挂接时的分镜 id，其余来源为 null。 */
  storyboardId: string | null;
  /** 轨道挂接时的轨道 id，其余来源为 null。 */
  videoTrackId: string | null;
  /** 目标资产自己的项目 id；与 join 行项目不同即为跨项目提示的依据。 */
  targetProjectId: string | null;
  /** join 行上的顺序号，用于同组内排序。 */
  order: number;
  /** 展示名（剧集、分镜或轨道标题）；null 表示取不到名字。 */
  name?: string | null;
}

/** 同一剧集下的引用分组；没有剧集上下文的引用单独成组。 */
export interface EpisodeReferenceGroup {
  /** 分组键：剧集 id；没有剧集的引用归到 `scriptEpisodeId` 为 null 的那组。 */
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  episodeName?: string | null;
  items: AssetReferenceItem[];
}

/** `found: false` 表示目标资产不存在；不是「存在但没有引用」（那种情况返回空分组列表）。 */
export type AssetReferenceResult =
  | { found: true; byEpisode: EpisodeReferenceGroup[] }
  | { found: false };

/** 反查入参：已授权调用方用户、上下文项目与目标资产。 */
export interface AssetReferenceLookupInput {
  userId: string;
  /** 调用方上下文项目也必须属于当前用户且未删除。 */
  projectId: string;
  assetId: string;
  assetKind: "asset" | "derived_asset";
}

/** 固定判定顺序：dangling → unlinked_episode → cross_project → active。 */
export function resolveAssetReferences(
  db: MarkArtLandDb,
  input: AssetReferenceLookupInput,
): AssetReferenceResult {
  const { assetId, assetKind } = input;
  if (!input.userId) return { found: false };
  const visibleProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.userId, input.userId), eq(projects.deletedAt, 0)))
    .all()
    .map((row) => row.id);
  const visibleProjects = new Set(visibleProjectIds);
  if (!visibleProjects.has(input.projectId)) return { found: false };

  // 按用户域而非单个项目查，保留合法的跨项目复用。
  const targetTable = assetKind === "asset" ? assets : derivedAssets;
  const target = db
    .select()
    .from(targetTable)
    .where(and(eq(targetTable.id, assetId), inArray(targetTable.projectId, visibleProjectIds)))
    .get();
  if (!target) return { found: false };

  const items: AssetReferenceItem[] = [];

  const episodeLinks = db
    .select()
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.assetId, assetId),
        eq(scriptEpisodeAssets.assetKind, assetKind),
        inArray(scriptEpisodeAssets.projectId, visibleProjectIds),
      ),
    )
    .all();
  const episodeIdSet = new Set(episodeLinks.map((link) => link.scriptEpisodeId));
  const episodeRows = episodeIdSet.size
    ? db
        .select()
        .from(scriptEpisodes)
        .where(inArray(scriptEpisodes.id, [...episodeIdSet]))
        .all()
    : [];
  const episodeById = new Map(episodeRows.map((row) => [row.id, row]));
  for (const link of episodeLinks) {
    const episode = episodeById.get(link.scriptEpisodeId);
    if (episode && !visibleProjects.has(episode.projectId)) continue;
    if (!episode) {
      items.push(
        item(
          link.id,
          "episode",
          "dangling",
          assetId,
          assetKind,
          link.scriptEpisodeId,
          null,
          null,
          null,
          target.projectId,
          0,
        ),
      );
      continue;
    }
    // 剧集行在但 id 对不上任何一个剧集：判 dangling；否则 join 行与目标资产不同项目即跨项目。
    const status = link.projectId !== target.projectId ? "cross_project" : "active";
    const episodeName = episode.name
      ? `EP${episode.episode} · ${episode.name}`
      : `EP${episode.episode}`;
    items.push(
      item(
        link.id,
        "episode",
        status,
        assetId,
        assetKind,
        episode.id,
        episode.episode,
        null,
        null,
        target.projectId,
        0,
        episodeName,
      ),
    );
  }

  const storyboardLinks = db
    .select()
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.assetId, assetId),
        eq(storyboardAssets.assetKind, assetKind),
        inArray(storyboardAssets.projectId, visibleProjectIds),
      ),
    )
    .all();
  const storyboardIdSet = new Set(storyboardLinks.map((link) => link.storyboardId));
  const storyboardRows = storyboardIdSet.size
    ? db
        .select()
        .from(storyboards)
        .where(inArray(storyboards.id, [...storyboardIdSet]))
        .all()
    : [];
  const storyboardById = new Map(storyboardRows.map((row) => [row.id, row]));
  for (const link of storyboardLinks) {
    const storyboard = storyboardById.get(link.storyboardId);
    if (storyboard && !visibleProjects.has(storyboard.projectId)) continue;
    if (!storyboard) {
      items.push(
        item(
          link.id,
          "storyboard",
          "dangling",
          assetId,
          assetKind,
          null,
          null,
          link.storyboardId,
          null,
          target.projectId,
          link.order,
        ),
      );
      continue;
    }
    const sbTitle = `第 ${storyboard.sceneNo || 1} 场 · 镜 ${storyboard.order}${
      storyboard.subtitle ? ` · ${storyboard.subtitle}` : ""
    }`;
    if (!storyboard.scriptEpisodeId) {
      items.push(
        item(
          link.id,
          "storyboard",
          "unlinked_episode",
          assetId,
          assetKind,
          null,
          null,
          storyboard.id,
          null,
          target.projectId,
          link.order,
          sbTitle,
        ),
      );
      continue;
    }
    const status = link.projectId !== target.projectId ? "cross_project" : "active";
    items.push(
      item(
        link.id,
        "storyboard",
        status,
        assetId,
        assetKind,
        storyboard.scriptEpisodeId,
        null,
        storyboard.id,
        null,
        target.projectId,
        link.order,
        sbTitle,
      ),
    );
  }

  const trackRefLinks = db
    .select()
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.sourceId, assetId),
        eq(videoTrackReferences.sourceKind, assetKind),
        inArray(videoTrackReferences.projectId, visibleProjectIds),
      ),
    )
    .all();
  const trackIdSet = new Set(trackRefLinks.map((link) => link.videoTrackId));
  const trackRows = trackIdSet.size
    ? db
        .select()
        .from(videoTracks)
        .where(inArray(videoTracks.id, [...trackIdSet]))
        .all()
    : [];
  const trackById = new Map(trackRows.map((row) => [row.id, row]));
  const memberStoryboards = new Map<string, string[]>();
  if (trackIdSet.size) {
    const members = db
      .select()
      .from(videoTrackStoryboards)
      .where(inArray(videoTrackStoryboards.videoTrackId, [...trackIdSet]))
      .all();
    for (const member of members) {
      const list = memberStoryboards.get(member.videoTrackId) ?? [];
      list.push(member.storyboardId);
      memberStoryboards.set(member.videoTrackId, list);
    }
  }
  for (const link of trackRefLinks) {
    const track = trackById.get(link.videoTrackId);
    if (track && !visibleProjects.has(track.projectId)) continue;
    if (!track) {
      items.push(
        item(
          link.id,
          "video_track",
          "dangling",
          assetId,
          assetKind,
          null,
          null,
          null,
          link.videoTrackId,
          target.projectId,
          link.order,
        ),
      );
      continue;
    }
    const trkTitle = `轨道 ${track.order}${track.prompt ? ` · ${track.prompt}` : ""}`;
    if (!track.scriptEpisodeId) {
      items.push(
        item(
          link.id,
          "video_track",
          "unlinked_episode",
          assetId,
          assetKind,
          null,
          null,
          null,
          track.id,
          target.projectId,
          link.order,
          trkTitle,
        ),
      );
      continue;
    }
    const status = link.projectId !== target.projectId ? "cross_project" : "active";
    items.push(
      item(
        link.id,
        "video_track",
        status,
        assetId,
        assetKind,
        track.scriptEpisodeId,
        null,
        null,
        track.id,
        target.projectId,
        link.order,
        trkTitle,
      ),
    );
  }

  const groupEpisodeIds = [
    ...new Set(items.map((it) => it.scriptEpisodeId).filter((id): id is string => Boolean(id))),
  ];
  const groupEpisodes = groupEpisodeIds.length
    ? db.select().from(scriptEpisodes).where(inArray(scriptEpisodes.id, groupEpisodeIds)).all()
    : [];
  const episodeNumberById = new Map(groupEpisodes.map((row) => [row.id, row.episode]));
  const episodeNameById = new Map(groupEpisodes.map((row) => [row.id, row.name]));
  const hiddenEpisodeIds = new Set(
    groupEpisodes.filter((row) => !visibleProjects.has(row.projectId)).map((row) => row.id),
  );

  /**
   * 分组顺序是发现顺序（剧集 → 分镜 → 轨道），不按剧集号排序；没有剧集上下文的引用单独成组
   * （`scriptEpisodeId` 为 null）。组内顺序沿用 join 行上的 `order`。
   */
  const groups = new Map<string, EpisodeReferenceGroup>();
  for (const it of items) {
    // 脏历史关系指向真实外部剧集时整体隐藏，不能伪装为 dangling 后仍输出其 ID。
    if (it.scriptEpisodeId && hiddenEpisodeIds.has(it.scriptEpisodeId)) continue;
    const key = it.scriptEpisodeId ?? "__none__";
    let group = groups.get(key);
    if (!group) {
      group = {
        scriptEpisodeId: it.scriptEpisodeId,
        episodeNumber: it.scriptEpisodeId
          ? (episodeNumberById.get(it.scriptEpisodeId) ?? null)
          : null,
        episodeName: it.scriptEpisodeId ? (episodeNameById.get(it.scriptEpisodeId) ?? null) : null,
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(it);
  }

  return { found: true, byEpisode: [...groups.values()] };
}

/** 组装一条引用记录；缺省的名字归一成 null，避免 undefined 混进 JSON 响应。 */
function item(
  joinId: string,
  source: AssetReferenceSource,
  status: AssetReferenceStatus,
  targetId: string,
  targetKind: "asset" | "derived_asset",
  scriptEpisodeId: string | null,
  episodeNumber: number | null,
  storyboardId: string | null,
  videoTrackId: string | null,
  targetProjectId: string | null,
  order: number,
  name?: string | null,
): AssetReferenceItem {
  return {
    joinId,
    source,
    status,
    targetId,
    targetKind,
    scriptEpisodeId,
    episodeNumber,
    storyboardId,
    videoTrackId,
    targetProjectId,
    order,
    name: name ?? null,
  };
}
