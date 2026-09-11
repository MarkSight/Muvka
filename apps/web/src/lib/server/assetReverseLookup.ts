import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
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
 * Reverse lookup of where an asset (or derived asset) is referenced.
 *
 * Pure read-only aggregation over the authoritative relation tables —
 * `scriptEpisodeAssets`, `storyboardAssets`, `videoTrackReferences` — grouped by
 * script episode. Never writes, never mutates its inputs.
 */

export type AssetReferenceStatus = "active" | "cross_project" | "dangling" | "unlinked_episode";

export type AssetReferenceSource = "episode" | "storyboard" | "video_track";

export interface AssetReferenceItem {
  /** join row id (scriptEpisodeAssets / storyboardAssets / videoTrackReferences) */
  joinId: string;
  source: AssetReferenceSource;
  status: AssetReferenceStatus;
  targetId: string;
  targetKind: "asset" | "derived_asset";
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  storyboardId: string | null;
  videoTrackId: string | null;
  /** target asset's own projectId — used to surface a cross-project hint. */
  targetProjectId: string | null;
  order: number;
  name?: string | null;
}

export interface EpisodeReferenceGroup {
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  episodeName?: string | null;
  items: AssetReferenceItem[];
}

export type AssetReferenceResult =
  | { found: true; byEpisode: EpisodeReferenceGroup[] }
  | { found: false };

export interface AssetReferenceLookupInput {
  projectId: string;
  assetId: string;
  assetKind: "asset" | "derived_asset";
}

/** Fixed decision order: dangling → unlinked_episode → cross_project → active. */
export function resolveAssetReferences(
  db: MarkArtLandDb,
  input: AssetReferenceLookupInput,
): AssetReferenceResult {
  const { assetId, assetKind } = input;

  // Target and join rows are looked up by asset id globally (not scoped to the
  // queried project): assets are reusable across projects, and the four-state
  // classification (D-002/L1) compares each join row's own projectId against the
  // target's — a cross-project reference must be findable even when the join
  // row lives in another project.
  const targetTable = assetKind === "asset" ? assets : derivedAssets;
  const target = db.select().from(targetTable).where(eq(targetTable.id, assetId)).get();
  if (!target) return { found: false };

  const items: AssetReferenceItem[] = [];

  const episodeLinks = db
    .select()
    .from(scriptEpisodeAssets)
    .where(
      and(eq(scriptEpisodeAssets.assetId, assetId), eq(scriptEpisodeAssets.assetKind, assetKind)),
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
    .where(and(eq(storyboardAssets.assetId, assetId), eq(storyboardAssets.assetKind, assetKind)))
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

  const groups = new Map<string, EpisodeReferenceGroup>();
  for (const it of items) {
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
