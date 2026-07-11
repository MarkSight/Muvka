import type { MarkArtLandDb } from "@markartland/db";
import {
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { deriveAsset } from "./dataObjects/assetCommands";
import { createStoryboard, linkStoryboardAsset } from "./dataObjects/storyboardCommands";
import { createTrack, replaceTrackStoryboards } from "./dataObjects/trackCommands";

export type ConnectedCanvasNodeInput = {
  projectId: string;
  episodeId: string;
  source: { kind: "asset" | "derived" | "storyboard"; id: string };
  nodeType: "derived" | "storyboard" | "track";
  position: { x: number; y: number };
  name?: string;
  variationKind?: string;
};

export class CanvasNodeCreationError extends Error {
  constructor(public code: "invalid_connection" | "source_not_found" | "episode_not_found") {
    super(code);
  }
}

export function createConnectedCanvasNode(db: MarkArtLandDb, input: ConnectedCanvasNodeInput) {
  return db.transaction((tx) => {
    const episode = tx
      .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.episodeId)),
      )
      .get();
    if (!episode) throw new CanvasNodeCreationError("episode_not_found");

    const timestamp = now();
    const createdPositions: Record<string, { x: number; y: number }> = {};
    let nodeId: string;
    let nodeKind: "derived" | "storyboard" | "track";

    if (input.nodeType === "derived") {
      if (input.source.kind !== "asset" || !input.name?.trim()) {
        throw new CanvasNodeCreationError("invalid_connection");
      }
      const base = tx
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, input.projectId), eq(assets.id, input.source.id)))
        .get();
      if (!base) throw new CanvasNodeCreationError("source_not_found");
      nodeId = newId("das");
      nodeKind = "derived";
      const result = deriveAsset(
        tx,
        { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
        {
          id: nodeId,
          baseAssetId: base.id,
          kind: input.variationKind || "other",
          name: input.name.trim(),
          prompt: base.prompt,
          referenceImagePath: base.generatedImagePath ?? base.referenceImagePath,
          createdAt: timestamp,
        },
      );
      if (!result.ok) throw new CanvasNodeCreationError("source_not_found");
      createdPositions[`da:${nodeId}`] = input.position;
    } else if (input.nodeType === "storyboard") {
      if (input.source.kind !== "asset" && input.source.kind !== "derived") {
        throw new CanvasNodeCreationError("invalid_connection");
      }
      const sourceExists =
        input.source.kind === "asset"
          ? tx
              .select({ id: assets.id })
              .from(assets)
              .where(and(eq(assets.projectId, input.projectId), eq(assets.id, input.source.id)))
              .get()
          : tx
              .select({ id: derivedAssets.id })
              .from(derivedAssets)
              .where(
                and(
                  eq(derivedAssets.projectId, input.projectId),
                  eq(derivedAssets.id, input.source.id),
                ),
              )
              .get();
      if (!sourceExists) throw new CanvasNodeCreationError("source_not_found");
      const last = tx
        .select({ order: storyboards.order, sceneNo: storyboards.sceneNo })
        .from(storyboards)
        .where(
          and(
            eq(storyboards.projectId, input.projectId),
            eq(storyboards.scriptEpisodeId, input.episodeId),
          ),
        )
        .orderBy(desc(storyboards.order))
        .get();
      nodeId = newId("stb");
      nodeKind = "storyboard";
      const createdBoard = createStoryboard(
        tx,
        { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
        {
          id: nodeId,
          scriptEpisodeId: input.episodeId,
          episode: episode.episode,
          sceneNo: last?.sceneNo ?? 1,
          order: (last?.order ?? -1) + 1,
          durationSec: 3,
          relatedAssetIds: [input.source.id],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      );
      if (!createdBoard.ok) throw new CanvasNodeCreationError("invalid_connection");
      const linked = linkStoryboardAsset(
        tx,
        { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
        nodeId,
        {
          assetId: input.source.id,
          assetKind: input.source.kind === "derived" ? "derived_asset" : "asset",
        },
      );
      if (!linked.ok) throw new CanvasNodeCreationError("source_not_found");
      createdPositions[`sb:${nodeId}`] = input.position;

      const lastTrack = tx
        .select({ order: videoTracks.order })
        .from(videoTracks)
        .where(
          and(
            eq(videoTracks.projectId, input.projectId),
            eq(videoTracks.scriptEpisodeId, input.episodeId),
          ),
        )
        .orderBy(desc(videoTracks.order))
        .get();
      const trackId = newId("trk");
      const createdTrack = createTrack(
        tx,
        { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
        {
          id: trackId,
          projectId: input.projectId,
          scriptEpisodeId: input.episodeId,
          order: (lastTrack?.order ?? -1) + 1,
          storyboardId: nodeId,
          durationSec: 3,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      );
      if (
        !createdTrack.ok ||
        !replaceTrackStoryboards(
          tx,
          { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
          trackId,
          [nodeId],
        ).ok
      )
        throw new CanvasNodeCreationError("invalid_connection");
      createdPositions[`tr:${trackId}`] = { x: input.position.x + 320, y: input.position.y };
    } else {
      if (input.source.kind !== "storyboard") {
        throw new CanvasNodeCreationError("invalid_connection");
      }
      const board = tx
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, input.source.id)))
        .get();
      if (!board || board.scriptEpisodeId !== input.episodeId) {
        throw new CanvasNodeCreationError("source_not_found");
      }
      const lastTrack = tx
        .select({ order: videoTracks.order })
        .from(videoTracks)
        .where(
          and(
            eq(videoTracks.projectId, input.projectId),
            eq(videoTracks.scriptEpisodeId, input.episodeId),
          ),
        )
        .orderBy(desc(videoTracks.order))
        .get();
      nodeId = newId("trk");
      nodeKind = "track";
      const createdTrack = createTrack(
        tx,
        { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
        {
          id: nodeId,
          projectId: input.projectId,
          scriptEpisodeId: input.episodeId,
          order: (lastTrack?.order ?? -1) + 1,
          storyboardId: board.id,
          storyboardImagePath: board.imagePath,
          durationSec: board.durationSec > 0 ? board.durationSec : 5,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      );
      if (
        !createdTrack.ok ||
        !replaceTrackStoryboards(
          tx,
          { projectId: input.projectId, actor: "user", source: "canvas", operationId: newId("op") },
          nodeId,
          [board.id],
        ).ok
      )
        throw new CanvasNodeCreationError("invalid_connection");
      createdPositions[`tr:${nodeId}`] = input.position;
    }

    const workspace = tx
      .select()
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, input.projectId),
          eq(episodeProductionWorkspaces.scriptEpisodeId, input.episodeId),
          eq(episodeProductionWorkspaces.kind, "infinite_canvas"),
        ),
      )
      .get();
    const structured = workspace?.structured ?? {};
    const positions =
      structured.positions && typeof structured.positions === "object"
        ? (structured.positions as Record<string, { x: number; y: number }>)
        : {};
    const nextStructured = {
      ...structured,
      positions: { ...positions, ...createdPositions },
    };
    if (workspace) {
      tx.update(episodeProductionWorkspaces)
        .set({ structured: nextStructured, updatedAt: timestamp })
        .where(eq(episodeProductionWorkspaces.id, workspace.id))
        .run();
    } else {
      tx.insert(episodeProductionWorkspaces)
        .values({
          id: newId("epw"),
          projectId: input.projectId,
          scriptEpisodeId: input.episodeId,
          kind: "infinite_canvas",
          content: "",
          structured: nextStructured,
          updatedAt: timestamp,
        })
        .run();
    }

    return { nodeId, nodeKind, positions: createdPositions };
  });
}
