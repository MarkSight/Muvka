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
import type { DbTransaction, MuvkaDb } from "@muvka/db";
import {
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTracks,
} from "@muvka/db";
import {
  CANVAS_NOTES_MAX,
  CANVAS_NOTE_TEXT_MAX,
  type CanvasNote,
  CanvasNotesSchema,
  canvasNotePositionKey,
  newId,
  now,
} from "@muvka/shared";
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
export function createConnectedCanvasNode(db: MuvkaDb, input: ConnectedCanvasNodeInput) {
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
    mergeCanvasPositions(tx, {
      projectId: input.projectId,
      episodeId: input.episodeId,
      positions: createdPositions,
    });

    return { nodeId, nodeKind, positions: createdPositions };
  });
}

type LayoutStructured = Record<string, unknown>;
type Position = { x: number; y: number };

/**
 * 读出分集画布布局行，交给 `update` 改 `structured` 后写回；没有布局行就新建一行。
 * 必须在调用方的事务内执行：位置、备注与业务行要么一起落库、要么一起回滚。
 * 只改 `update` 返回的内容，其余键（视口、未知键）原样保留。
 */
function updateCanvasLayout(
  tx: DbTransaction,
  scope: { projectId: string; episodeId: string },
  update: (structured: LayoutStructured) => LayoutStructured,
): void {
  const timestamp = now();
  const workspace = tx
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, scope.projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scope.episodeId),
        // 只有无限画布工作区承载节点位置与备注，其他 kind 的工作区不参与。
        eq(episodeProductionWorkspaces.kind, "infinite_canvas"),
      ),
    )
    .get();
  // structured 允许为空；旧数据形状不对时由各调用方的更新函数按空处理，不抛错。
  const next = update({ ...(workspace?.structured ?? {}) });
  if (workspace) {
    tx.update(episodeProductionWorkspaces)
      .set({ structured: next, updatedAt: timestamp })
      .where(eq(episodeProductionWorkspaces.id, workspace.id))
      .run();
  } else {
    tx.insert(episodeProductionWorkspaces)
      .values({
        id: newId("epw"),
        projectId: scope.projectId,
        scriptEpisodeId: scope.episodeId,
        kind: "infinite_canvas",
        content: "",
        structured: next,
        updatedAt: timestamp,
      })
      .run();
  }
}

/** `structured.positions` 不是对象（旧数据形状）时按空表处理。 */
function positionsOf(structured: LayoutStructured): Record<string, Position> {
  return structured.positions && typeof structured.positions === "object"
    ? (structured.positions as Record<string, Position>)
    : {};
}

/**
 * 把一批节点位置合并进分集画布布局：已有位置与其他键原样保留，新键覆盖同名键。
 * 建节点与粘贴导入共用这一条路径，不各写一份「读行 → 合并 → 写回」。
 */
export function mergeCanvasPositions(
  tx: DbTransaction,
  input: { projectId: string; episodeId: string; positions: Record<string, Position> },
): void {
  updateCanvasLayout(tx, input, (structured) => ({
    ...structured,
    positions: { ...positionsOf(structured), ...input.positions },
  }));
}

/**
 * 布局 PUT 不得覆盖的服务端专属键：备注由备注命令写入，客户端读到的快照可能落后于服务端，
 * 整体覆盖会把读取之后新建的备注冲掉。
 */
export const SERVER_OWNED_LAYOUT_KEYS = ["notes"] as const;

/**
 * 合成布局 PUT 的写入内容：以请求体为准，但服务端专属键一律取当前行的值，
 * 当前行没有该键时丢弃请求体里的同名键。
 */
export function mergeServerOwnedLayout(
  current: LayoutStructured | null | undefined,
  incoming: LayoutStructured,
): LayoutStructured {
  const merged = { ...incoming };
  for (const key of SERVER_OWNED_LAYOUT_KEYS) {
    if (current && Object.hasOwn(current, key)) merged[key] = current[key];
    else delete merged[key];
  }
  return merged;
}

/** 备注命令的领域失败码；路由映射：`not_found` 404、`invalid_input` 400、`notes_limit_reached` 409。 */
export type CanvasNoteFailure = {
  ok: false;
  code: "not_found" | "invalid_input" | "notes_limit_reached";
};

const noteFailure = (code: CanvasNoteFailure["code"]): CanvasNoteFailure => ({ ok: false, code });

/** 备注文本合法：去空白后非空且不超过上限。 */
function validNoteText(text: string): boolean {
  return text.trim().length > 0 && text.length <= CANVAS_NOTE_TEXT_MAX;
}

/** 读布局里的备注；字段不合法（旧数据或被改坏）按空数组处理，不抛错。 */
function notesOf(structured: LayoutStructured): CanvasNote[] {
  const parsed = CanvasNotesSchema.safeParse(structured.notes);
  return parsed.success ? parsed.data : [];
}

function episodeInProject(tx: DbTransaction, projectId: string, episodeId: string): boolean {
  return Boolean(
    tx
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get(),
  );
}

/**
 * 新建一条备注并写入它的位置（`nt:<id>`）。备注只给用户自己看，不进任何 Agent 上下文。
 * 同事务内校验分集归属、文本与条数上限（每集 500 条）。
 */
export function createCanvasNote(
  db: MuvkaDb,
  input: { projectId: string; episodeId: string; text: string; position: Position },
): { ok: true; note: CanvasNote; positions: Record<string, Position> } | CanvasNoteFailure {
  if (
    !validNoteText(input.text) ||
    !Number.isFinite(input.position.x) ||
    !Number.isFinite(input.position.y)
  ) {
    return noteFailure("invalid_input");
  }
  return db.transaction((tx) => {
    if (!episodeInProject(tx, input.projectId, input.episodeId)) return noteFailure("not_found");
    const timestamp = now();
    const note: CanvasNote = {
      id: newId("nt"),
      text: input.text,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const key = canvasNotePositionKey(note.id);
    let full = false;
    updateCanvasLayout(tx, input, (structured) => {
      const notes = notesOf(structured);
      if (notes.length >= CANVAS_NOTES_MAX) {
        full = true;
        return structured;
      }
      return {
        ...structured,
        notes: [...notes, note],
        positions: { ...positionsOf(structured), [key]: input.position },
      };
    });
    if (full) return noteFailure("notes_limit_reached");
    return { ok: true as const, note, positions: { [key]: input.position } };
  });
}

/** 修改备注文本，只动 `text` 与 `updatedAt`。 */
export function updateCanvasNoteText(
  db: MuvkaDb,
  input: { projectId: string; episodeId: string; noteId: string; text: string },
): { ok: true; note: CanvasNote } | CanvasNoteFailure {
  if (!validNoteText(input.text)) return noteFailure("invalid_input");
  return db.transaction((tx) => {
    if (!episodeInProject(tx, input.projectId, input.episodeId)) return noteFailure("not_found");
    let updated: CanvasNote | null = null;
    updateCanvasLayout(tx, input, (structured) => {
      const notes = notesOf(structured);
      const current = notes.find((note) => note.id === input.noteId);
      if (!current) return structured;
      const next: CanvasNote = { ...current, text: input.text, updatedAt: now() };
      updated = next;
      return {
        ...structured,
        notes: notes.map((note) => (note.id === input.noteId ? next : note)),
      };
    });
    return updated ? { ok: true as const, note: updated } : noteFailure("not_found");
  });
}

/** 删除备注，同时删掉它的位置；布局里其他备注与位置不动。 */
export function deleteCanvasNote(
  db: MuvkaDb,
  input: { projectId: string; episodeId: string; noteId: string },
): { ok: true } | CanvasNoteFailure {
  return db.transaction((tx) => {
    if (!episodeInProject(tx, input.projectId, input.episodeId)) return noteFailure("not_found");
    let removed = false;
    updateCanvasLayout(tx, input, (structured) => {
      const notes = notesOf(structured);
      if (!notes.some((note) => note.id === input.noteId)) return structured;
      removed = true;
      const { [canvasNotePositionKey(input.noteId)]: _gone, ...positions } =
        positionsOf(structured);
      return {
        ...structured,
        notes: notes.filter((note) => note.id !== input.noteId),
        positions,
      };
    });
    return removed ? { ok: true as const } : noteFailure("not_found");
  });
}
