/**
 * 画布节点创建：画布是业务行之上的图视图，拖拽建节点时在一个事务里写入业务行、关联行与
 * 画布位置，任一步失败整笔回滚，画布上不会留下半成品节点。
 *
 * 数据通道：画布 `/canvas/node` 路由 → 本模块 → `assets`/`derivedAssets`/`storyboards`/
 * `videoTracks` 及其关联行；节点位置写进 `episodeProductionWorkspaces.structured.positions`。
 *
 * 不变量：
 *   1. 连接方向固定为 `assets/derivedAssets → storyboards → videoTracks`；反向或不兼容的
 *      组合抛 `invalid_connection`，不写任何行——画布不能凭空造出上游对象；
 *   2. 分镜节点必须同时建出它的视频轨与关联行（一镜一轨），否则轨道构建只看到半个图；
 *   3. 位置按 `da:<派生资产 id>`、`sb:<分镜 id>`、`tr:<视频轨 id>` 为 key 合并进既有
 *      `positions`，其他节点的位置原样保留。
 *
 * 边界：不鉴权、不查配额、不入队任务；鉴权由路由的 `requireProject` 负责，提示词自动生成
 * 在事务提交后由调用方执行。
 */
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

/** 建节点的输入，由画布路由的 schema 校验后传入。 */
export type ConnectedCanvasNodeInput = {
  projectId: string;
  episodeId: string;
  /** 上游节点；与 `nodeType` 组成合法方向：`asset` → 派生/分镜，`derived` → 分镜，
   *  `storyboard` → 视频轨。 */
  source: { kind: "asset" | "derived" | "storyboard"; id: string };
  /** 要建的节点类型，必须与 `source.kind` 组成合法方向。 */
  nodeType: "derived" | "storyboard" | "track";
  /** 画布坐标系下的坐标，单位 px（左上原点），只落进工作区布局，不参与渲染计算。 */
  position: { x: number; y: number };
  /** 仅派生资产使用：新节点名，空白字符串按非法连接处理。 */
  name?: string;
  /** 仅派生资产使用：变体类型，缺省按 `other` 落库。 */
  variationKind?: string;
};

/** 建节点的领域失败；`code` 同时是路由响应的 `error` 值，`*_not_found` 映射 404，其余 400。 */
export class CanvasNodeCreationError extends Error {
  /** `invalid_connection` 方向不合法；`source_not_found` 上游不存在；`episode_not_found`
   *  剧集不属于本项目。 */
  constructor(public code: "invalid_connection" | "source_not_found" | "episode_not_found") {
    super(code);
  }
}

/**
 * 按拖拽起点建一个画布节点，返回新节点 id、类型与本次新增的位置表。
 *
 * 校验剧集归属 → 校验连接方向与上游存在 → 建业务行与关联行 → 合并画布位置，全在一个事务里；
 * 抛 `CanvasNodeCreationError` 会回滚本次全部写入（测试断言失败后各表无残留）。
 *
 * 隐含行为：建分镜节点会连带建一条视频轨并排到该集轨道末尾；画布建的分镜时长固定 3 秒，
 * 轨道时长取分镜时长；从分镜拖出轨道节点时取分镜的时长与图片路径作初始值。
 *
 * @throws {CanvasNodeCreationError} 剧集、上游或下游行写入失败时。
 */
export function createConnectedCanvasNode(db: MarkArtLandDb, input: ConnectedCanvasNodeInput) {
  return db.transaction((tx) => {
    const episode = tx
      .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.episodeId)),
      )
      .get();
    // 剧集不存在或不属于本项目都按未找到处理，避免跨项目建节点。
    if (!episode) throw new CanvasNodeCreationError("episode_not_found");

    // 本次写入的所有行共用一个时间戳，createdAt/updatedAt 不会出现毫秒级抖动。
    const timestamp = now();
    const createdPositions: Record<string, { x: number; y: number }> = {};
    let nodeId: string;
    let nodeKind: "derived" | "storyboard" | "track";

    // 三分支对应固定方向的三种合法连接，每个分支内部再校验上游类型。
    if (input.nodeType === "derived") {
      // 派生节点只能从底资产出发，且必须有名字：画布上靠名字区分同名变体。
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
      // 画布动作统一记为 `user`/`canvas`，审计时与 agent 写入区分开。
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
      // 分镜的上游只能是资产或派生资产；两者都要在本项目里存在。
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
      // 分镜挂在剧集末尾：order 取该集最大值 +1，sceneNo 沿用最后一个分镜的场号，
      // 新分镜默认与上一个分镜同场。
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
          // 画布新建的分镜先给 3 秒，等用户在 Inspector 里改成实际时长。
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

      // 一镜一轨：分镜建好立刻补一条轨道并排到该集末尾，让轨道构建直接看到完整的图；
      // 轨道节点的位置记在分镜右侧（见下方 createdPositions）。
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
      // 轨道节点位置 = 分镜位置右移 320 px（画布 px）；该偏移由测试锁定。
      createdPositions[`tr:${trackId}`] = { x: input.position.x + 320, y: input.position.y };
    } else {
      // 反向的分镜 → 视频轨：上游分镜必须属于本集，跨集连接按源不存在处理。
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
          // 旧分镜可能没有时长；非正数回退 5 秒，否则轨道没有可用时长。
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

    // 位置与业务行同事务落库：这一步失败会把节点一起回滚，画布不会读到没有位置的节点。
    const workspace = tx
      .select()
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, input.projectId),
          eq(episodeProductionWorkspaces.scriptEpisodeId, input.episodeId),
          // 只有无限画布工作区承载节点位置，其他 kind 的工作区不参与。
          eq(episodeProductionWorkspaces.kind, "infinite_canvas"),
        ),
      )
      .get();
    // structured 允许为空；positions 不是对象（旧数据形状）时按空表处理，不抛错。
    const structured = workspace?.structured ?? {};
    const positions =
      structured.positions && typeof structured.positions === "object"
        ? (structured.positions as Record<string, { x: number; y: number }>)
        : {};
    const nextStructured = {
      ...structured,
      positions: { ...positions, ...createdPositions },
    };
    // 有工作区行就合并 positions，没有就新建一行；两种路径都不动其他节点。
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
