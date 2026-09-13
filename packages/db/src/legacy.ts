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
 * One-time conversion of pre-episode-layer data into the episode model.
 * Idempotent — every step only fills gaps, so it is safe to run on every
 * startup right after runMigrations():
 *
 * 1. script_workspaces(kind="script") rows are parsed into script_episodes
 *    (one row per <scriptItem>; the whole document as EP1 when untagged),
 *    then the legacy workspace row is deleted.
 * 2. storyboards/video_tracks gain scriptEpisodeId backfilled from their
 *    episode number / linked storyboard.
 * 3. JSON relationship arrays (relatedAssetIds, relatedScriptIds,
 *    referenceAssetIds, audioAssetIds, storyboardId) are normalized into the
 *    join tables, preserving array order.
 */
export function migrateLegacyEpisodeData(db: MarkArtLandDb): void {
  convertScriptWorkspaces(db);
  backfillStoryboardEpisodes(db);
  backfillStoryboardAssets(db);
  backfillTrackEpisodesAndJoins(db);
  backfillScriptEpisodeAssets(db);
}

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

function backfillTrackEpisodesAndJoins(db: MarkArtLandDb): void {
  const tracks = db.select().from(videoTracks).all();
  for (const track of tracks) {
    db.$client
      .transaction(() => {
        // episode ownership via the legacy single-storyboard link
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
        // membership join from the legacy 1:1 link. The pointer is a plain text
        // column (no FK), so it can dangle after a storyboard is removed elsewhere
        // (e.g. duplicate-slot repair); only materialize the join when the target
        // row still exists, otherwise the insert trips the join-table FK.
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
        // reference joins from the legacy JSON arrays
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
          // Legacy arrays may hold ids that never matched a durable row; only
          // link entries that resolve to a real script episode.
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
