/**
 * 单集修订的保存点与整集恢复：把一集（正文 + 工作区 + 分镜 + 视频轨）打成快照，或把旧快照恢复成新修订。
 *
 * 数据通道：episodes 路由与 agent 工具 → 本模块 → `versionSnapshots`（`objectKind` 为
 * `episode_revision:<epsid>`），修订头由 `snapshotEpisodeBeforeMutation` 推进；恢复时重写
 * `scriptEpisodes`、`episodeProductionWorkspaces`、分镜与视频轨及其关联行。
 * 边界：不做鉴权，`context.projectId` 必须是已授权项目；保存与恢复都要求 `expectedVersion`。
 * 不变量：
 *   1. 快照与修订头推进在同一事务内完成，客户端拿旧版本号不会被服务端重新读取后放过（CAS 保存点）；
 *   2. 恢复是「旧载荷写成新修订」，修订号只增不减，绝不把修订头退回快照版本；
 *   3. 恢复前先对当前状态打一个 `restore` 快照，恢复失败整笔事务回滚（含该快照）；
 *   4. 恢复载荷先整体校验（字段形状、外键在载荷内闭合），非法载荷不写任何行。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `episodeRevisionHeads` 与 `versionSnapshots` 的命令 owner，注释里不得出现调用形态的表写入。
 */
import {
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  scriptEpisodes,
  versionSnapshots,
} from "@markartland/db";
import { now, projectChange } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
} from "../episodeRevisionSerializer";
import { snapshotEpisodeBeforeMutation } from "../episodeRevisionSnapshot";
import {
  type DomainFailure,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import {
  type RestorableStoryboardAssetRow,
  type RestorableStoryboardRow,
  restoreEpisodeStoryboards,
} from "./storyboardCommands";
import {
  type RestorableTrackReferenceRow,
  type RestorableTrackRow,
  type RestorableTrackStoryboardRow,
  clearEpisodeTracksForRestore,
  restoreEpisodeTracks,
} from "./trackCommands";

/** 修订原因：`save_point` 手动保存点、`bulk_edit` 批量编辑前、`restore` 恢复前自动打点（外部不可传）。 */
export type EpisodeRevisionReason = "save_point" | "bulk_edit" | "restore";

/** 事务内中止：把领域失败包成异常抛出，由最外层拆开原样返回；非本类的异常继续上抛。 */
class RevisionAbort extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

/** 校验 `OperationContext` 与剧集 id、`expectedVersion`；返回项目 id 或 `invalid_input` 失败。 */
function validContext(context: OperationContext, episodeId: unknown) {
  if (!context || typeof context !== "object")
    return domainFailure("invalid_input", "operation context is required");
  const projectId = typeof context.projectId === "string" ? context.projectId.trim() : "";
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (typeof episodeId !== "string" || !episodeId.trim())
    return domainFailure("invalid_input", "episodeId is required");
  if (!Number.isInteger(context.expectedVersion) || (context.expectedVersion ?? -1) < 0)
    return domainFailure("invalid_input", "expectedVersion must be a non-negative integer");
  return projectId;
}

/** 备注可选；给了必须是字符串且不超过 200 字，否则 `invalid_input`。返回 null 表示放行。 */
function validNote(note: string | undefined) {
  if (note !== undefined && typeof note !== "string")
    return domainFailure("invalid_input", "note must be a string");
  return note !== undefined && note.length > 200
    ? domainFailure("invalid_input", "note must not exceed 200 characters")
    : null;
}

/**
 * CAS 保存点：快照与单调递增的修订头在同一次事务里推进，客户端拿旧版本号不会被服务端重新读取后放过。
 *
 * 只接受 `save_point` 与 `bulk_edit` 两种原因（`restore` 由恢复流程内部使用）；
 * 版本不一致时由 `snapshotEpisodeBeforeMutation` 返回 `version_conflict`。
 */
export function saveEpisodeRevision(
  db: MarkArtLandDb,
  context: OperationContext,
  episodeId: string,
  input: { reason: Exclude<EpisodeRevisionReason, "restore">; note?: string },
) {
  const projectId = validContext(context, episodeId);
  if (typeof projectId !== "string") return projectId;
  if (!input || typeof input !== "object")
    return domainFailure("invalid_input", "revision input is required");
  if (input.reason !== "save_point" && input.reason !== "bulk_edit")
    return domainFailure("invalid_input", "Invalid episode revision reason");
  const invalidNote = validNote(input.note);
  if (invalidNote) return invalidNote;
  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    return snapshotEpisodeBeforeMutation(transactionalDb, projectId, episodeId, {
      reason: input.reason,
      expectedVersion: context.expectedVersion,
      note: input.note,
    });
  });
}

/** 要求是数组且每个元素都是非数组对象；否则返回 null，由调用方按 `invalid_input` 处理。 */
function strictObjects<T extends object>(value: unknown): T[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) return null;
  return value as T[];
}

/** 行必须有非空字符串 `id`：恢复按 id 重建关联行，缺 id 就无法定位。 */
function validStableId(row: object): boolean {
  return "id" in row && typeof row.id === "string" && row.id.trim().length > 0;
}

/**
 * 校验恢复载荷：集合形状、字段类型、时长正数，以及关联外键必须在同一载荷内闭合（分镜/视频轨 id 都能找到）。
 *
 * 返回 null 表示载荷不可用，调用方按 `invalid_input` 拒绝，不写任何行。
 */
function validatedRestoreCollections(target: ReturnType<typeof parseEpisodeRevisionSnapshot>) {
  if (!target || !target.episode || typeof target.episode !== "object") return null;
  const workspaces = strictObjects<Record<string, unknown>>(target.workspaces);
  const boards = strictObjects<RestorableStoryboardRow>(target.storyboards);
  const boardAssets = strictObjects<RestorableStoryboardAssetRow>(target.storyboardAssets);
  const tracks = strictObjects<RestorableTrackRow>(target.videoTracks);
  const trackBoards = strictObjects<RestorableTrackStoryboardRow>(target.videoTrackStoryboards);
  const trackRefs = strictObjects<RestorableTrackReferenceRow>(target.videoTrackReferences);
  if (!workspaces || !boards || !boardAssets || !tracks || !trackBoards || !trackRefs) return null;
  const collections = [workspaces, boards, boardAssets, tracks, trackBoards, trackRefs];
  if (collections.some((rows) => rows.some((row) => !validStableId(row)))) return null;
  if (
    !target.episode ||
    !Number.isInteger(target.episode.episode) ||
    (target.episode.episode as number) < 1 ||
    typeof target.episode.name !== "string" ||
    typeof target.episode.content !== "string" ||
    !target.episode.structured ||
    typeof target.episode.structured !== "object" ||
    Array.isArray(target.episode.structured)
  )
    return null;
  if (
    workspaces.some(
      (row) =>
        typeof row.kind !== "string" ||
        !row.kind.trim() ||
        typeof row.content !== "string" ||
        !row.structured ||
        typeof row.structured !== "object" ||
        Array.isArray(row.structured),
    )
  )
    return null;
  if (
    boards.some(
      (row) =>
        !Number.isInteger(row.episode) ||
        row.episode < 1 ||
        !Number.isInteger(row.sceneNo) ||
        !Number.isInteger(row.order) ||
        typeof row.durationSec !== "number" ||
        !Number.isFinite(row.durationSec) ||
        row.durationSec <= 0 ||
        (row.trackId !== null && typeof row.trackId !== "string") ||
        typeof row.visualPrompt !== "string" ||
        !row.videoDesc ||
        typeof row.videoDesc !== "object" ||
        !Array.isArray(row.relatedAssetIds) ||
        row.relatedAssetIds.some((id) => typeof id !== "string") ||
        typeof row.subtitle !== "string",
    )
  )
    return null;
  if (
    boardAssets.some(
      (row) =>
        typeof row.storyboardId !== "string" ||
        typeof row.assetId !== "string" ||
        typeof row.assetKind !== "string" ||
        !Number.isInteger(row.order),
    )
  )
    return null;
  if (
    tracks.some(
      (row) =>
        !Number.isInteger(row.order) ||
        (row.storyboardId !== null && typeof row.storyboardId !== "string") ||
        typeof row.prompt !== "string" ||
        !Array.isArray(row.referenceAssetIds) ||
        typeof row.durationSec !== "number" ||
        !Number.isFinite(row.durationSec) ||
        row.durationSec <= 0 ||
        (row.model !== null && typeof row.model !== "string") ||
        (row.aspectRatio !== null && typeof row.aspectRatio !== "string") ||
        (row.resolution !== null && typeof row.resolution !== "string") ||
        !Array.isArray(row.audioAssetIds),
    )
  )
    return null;
  if (
    trackBoards.some(
      (row) =>
        typeof row.videoTrackId !== "string" ||
        typeof row.storyboardId !== "string" ||
        !Number.isInteger(row.order),
    ) ||
    trackRefs.some(
      (row) =>
        typeof row.videoTrackId !== "string" ||
        typeof row.sourceKind !== "string" ||
        typeof row.sourceId !== "string" ||
        typeof row.role !== "string" ||
        !Number.isInteger(row.order),
    )
  )
    return null;
  const boardIds = new Set(boards.map((row) => row.id));
  const trackIds = new Set(tracks.map((row) => row.id));
  if (boardAssets.some((row) => !boardIds.has(row.storyboardId))) return null;
  if (trackBoards.some((row) => !trackIds.has(row.videoTrackId) || !boardIds.has(row.storyboardId)))
    return null;
  if (trackRefs.some((row) => !trackIds.has(row.videoTrackId))) return null;
  return { workspaces, boards, boardAssets, tracks, trackBoards, trackRefs };
}

/**
 * 把旧快照恢复成一次新修订；修订头只前进，不回退到快照版本。
 *
 * 必须带 `confirmDestructive`（恢复会先清掉当前工作区、分镜与视频轨）。快照必须属于本项目、本集且能解析，
 * 否则 `not_found`；载荷校验不过返回 `invalid_input`。事务内先给当前状态打一个 `restore` 快照，
 * 再依次写回正文、工作区、分镜与视频轨；任一步失败抛 {@link RevisionAbort}，整笔事务回滚。
 */
export function restoreEpisodeRevision(
  db: MarkArtLandDb,
  context: OperationContext,
  episodeId: string,
  snapshotId: string,
  input: { confirmDestructive: boolean; note?: string },
) {
  const projectId = validContext(context, episodeId);
  if (typeof projectId !== "string") return projectId;
  if (!input || typeof input !== "object")
    return domainFailure("invalid_input", "restore input is required");
  if (typeof snapshotId !== "string" || !snapshotId.trim())
    return domainFailure("invalid_input", "snapshotId is required");
  const invalidNote = validNote(input.note);
  if (invalidNote) return invalidNote;
  if (!input.confirmDestructive)
    return domainFailure("invalid_input", "confirmDestructive is required for restore");
  const candidate = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.id, snapshotId),
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .get();
  const target = candidate ? parseEpisodeRevisionSnapshot(candidate.snapshot) : null;
  const restoreCollections = validatedRestoreCollections(target);
  if (!candidate || !target) return domainFailure("not_found", "Revision snapshot not found");
  if (!restoreCollections)
    return domainFailure("invalid_input", "Revision snapshot contains invalid aggregate rows");
  try {
    return db.transaction((tx) => {
      const transactionalDb = tx as unknown as MarkArtLandDb;
      const preRestore = snapshotEpisodeBeforeMutation(transactionalDb, projectId, episodeId, {
        reason: "restore",
        expectedVersion: context.expectedVersion,
        note: input.note,
      });
      if (!preRestore.ok) throw new RevisionAbort(preRestore);
      const nextVersion = preRestore.version;

      const targetEpisode = target.episode;
      tx.update(scriptEpisodes)
        .set({
          episode: Number(targetEpisode.episode),
          name: String(targetEpisode.name ?? ""),
          content: String(targetEpisode.content ?? ""),
          structured: (targetEpisode.structured as Record<string, unknown>) ?? {},
          updatedAt: now(),
        })
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .run();

      // 工作区按「整集替换」恢复：先删掉本集全部工作区，再按载荷重建，
      // 免得快照里已经没有的 kind 作为残留留了下来。
      tx.delete(episodeProductionWorkspaces)
        .where(
          and(
            eq(episodeProductionWorkspaces.projectId, projectId),
            eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
          ),
        )
        .run();
      for (const workspace of restoreCollections.workspaces) {
        tx.insert(episodeProductionWorkspaces)
          .values({
            id: String(workspace.id),
            projectId,
            scriptEpisodeId: episodeId,
            kind: String(workspace.kind),
            content: String(workspace.content ?? ""),
            structured: (workspace.structured as Record<string, unknown>) ?? {},
            version: nextVersion,
            updatedAt: now(),
          })
          .run();
      }

      // 先清空本集视频轨（连同候选与 join 行）再重建：顺序不能反，重建后的轨道状态一律回到未生成。
      const clearTracks = clearEpisodeTracksForRestore(transactionalDb, context, episodeId);
      if (!clearTracks.ok) throw new RevisionAbort(clearTracks);
      const restoreBoards = restoreEpisodeStoryboards(
        transactionalDb,
        context,
        episodeId,
        restoreCollections.boards,
        restoreCollections.boardAssets,
      );
      if (!restoreBoards.ok) throw new RevisionAbort(restoreBoards);
      const restoreTracks = restoreEpisodeTracks(
        transactionalDb,
        context,
        episodeId,
        restoreCollections.tracks,
        restoreCollections.trackBoards,
        restoreCollections.trackRefs,
      );
      if (!restoreTracks.ok) throw new RevisionAbort(restoreTracks);
      return domainSuccess(
        { restoredSnapshotId: snapshotId, restoredFromVersion: candidate.version },
        [projectChange("episode_revision", { projectId, scriptEpisodeId: episodeId })],
        { version: nextVersion },
      );
    });
  } catch (error) {
    if (error instanceof RevisionAbort) return error.failure;
    throw error;
  }
}
