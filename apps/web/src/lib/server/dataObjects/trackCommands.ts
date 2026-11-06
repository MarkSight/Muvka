/**
 * 视频轨（`videoTracks`）的命令口：轨道、成员分镜、参考与关键帧、候选回填、末帧引用与恢复。
 *
 * 数据通道：轨道路由 / 画布 / 生产计划投影 / 剧集修订恢复 → 本模块 → `videoTracks`、
 * `videoTrackStoryboards`、`videoTrackReferences`、`videoCandidates`；生成状态由
 * `generationStateTransitions` 负责，媒体清理由 `mediaMutations` 负责。
 * 边界：本模块不提交 provider、不注册任务；成员与参考命令只改关系行和轨道上的反范式数组。
 * 事务：命令接受普通连接或调用方的事务句柄；需要自己开事务时走 {@link withRelationTransaction}
 * —— SQLite 不支持嵌套事务，已有外层事务时复用。
 * 修订守卫：改剧集内轨道的成员或参考关系前先 `snapshotEpisodeBeforeMutation`（原因
 * `bulk_edit`）；什么都没变的空操作分支换成 `checkEpisodeRevisionVersion` 只校验版本，
 * 不为无变化的写产生新修订。
 * 并发：末帧引用要求来源候选是「最新且指纹一致」的成功候选，否则 `version_conflict`；
 * 回填按 `(目标轨, 来源候选)` 判重，重复回填返回既有行。
 * 不变量：媒体不可变 —— 回填只新增候选行并引用来源文件的路径，不复制字节；本模块自身只在清空
 * 剧集轨道（{@link clearEpisodeTracksForRestore}）时删候选，单条轨道的清理交给
 * `mediaMutations.deleteVideoTrackRows`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `videoTracks`、`videoTrackStoryboards`、`videoTrackReferences`、`videoCandidates` 的写
 * owner 之一，注释里不得出现调用形态的表写入。
 */

import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  derivedAssets,
  scriptEpisodes,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import { newId, now, projectChange } from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { canonicalizeMentionFields, mentionIssueDetails } from "../assetMentionCatalog";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "../episodeRevisionSnapshot";
import { deleteVideoTrackRows, hasPatchChanges } from "../mediaMutations";
import {
  type DomainFailure,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { transitionTrackGeneration } from "./generationStateTransitions";

type RelationDb = MuvkaDb | DbTransaction;
type TransactionalRelationDb = RelationDb & {
  transaction<T>(callback: (tx: RelationDb) => T): T;
};
type Reference = { sourceKind: string; sourceId: string; role?: string };
export interface LastFrameReferenceInput {
  /** 末帧图片的存储路径，写进引用行的 `sourceId`。 */
  artifactPath: string;
  /** 生成出这张末帧的视频候选 id，用来判新旧。 */
  sourceCandidateId: string;
  /** 候选的输入指纹；与来源候选对不上说明它不是当次生成的结果。 */
  sourceFingerprint: string;
}
/** 关键帧引用：`holdSec` 是停留时长（秒），写入时限制在 1～6；`segmentNote` 是可选备注。 */
export type Keyframe = Reference & { holdSec: number; segmentNote?: string };
/**
 * 事务回调里回滚用的失败载体。SQLite 事务里不能直接 return 一个失败结果又回滚，所以用异常把
 * {@link DomainFailure} 抛出事务，外层 catch 再转成返回值；其他异常照原样继续抛。
 */
class RelationMutationAbort extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

/**
 * 计划投影专用写入器：接受外层事务句柄，让投影器用一次剧集修订把整批行一起提交。
 * 更新默认保留已生成的图片路径与选中的候选，只有显式 `resetGenerated` 才清空；
 * 返回 `changed: false` 表示字段与库里完全一致，没必要写。
 */
export function upsertProjectedTrack(
  db: RelationDb,
  input: typeof videoTracks.$inferInsert,
  resetGenerated: boolean,
) {
  const current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, input.projectId), eq(videoTracks.id, input.id)))
    .get();
  if (!current) {
    db.insert(videoTracks).values(input).run();
    return { created: true, changed: true };
  }
  const { id: _id, projectId: _projectId, createdAt: _createdAt, ...patch } = input;
  const resetPatch = resetGenerated
    ? {
        storyboardImagePath: null,
        lastFrameImagePath: null,
        selectedCandidateId: null,
        state: "idle",
        failureReason: null,
      }
    : {};
  const next = { ...patch, ...resetPatch };
  if (
    Object.entries(next).every(
      ([key, value]) =>
        JSON.stringify((current as Record<string, unknown>)[key]) === JSON.stringify(value),
    )
  ) {
    return { created: false, changed: false };
  }
  db.update(videoTracks)
    .set(next)
    .where(and(eq(videoTracks.projectId, input.projectId), eq(videoTracks.id, input.id)))
    .run();
  return { created: false, changed: true };
}

/**
 * 整体替换一条轨道的分镜成员（先删后插），顺序即 `order`，不写别的字段。
 * 顺序与集合都没变时返回 false 且不写库。
 */
export function replaceProjectedTrackStoryboards(
  db: RelationDb,
  projectId: string,
  videoTrackId: string,
  storyboardIds: string[],
) {
  const current = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, videoTrackId),
      ),
    )
    .orderBy(videoTrackStoryboards.order)
    .all()
    .map((row) => row.storyboardId);
  if (sameJson(current, storyboardIds)) return false;
  db.delete(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, videoTrackId),
      ),
    )
    .run();
  for (const [order, storyboardId] of storyboardIds.entries()) {
    db.insert(videoTrackStoryboards)
      .values({ id: newId("vts"), projectId, videoTrackId, storyboardId, order })
      .run();
  }
  return true;
}

/**
 * 整体替换一条轨道的参考引用（先删后插）。内容比较只按 `sourceKind` / `sourceId` / `role`
 * 三个字段，顺序变化也算改动；返回 false 表示没变。
 */
export function replaceProjectedTrackReferences(
  db: RelationDb,
  projectId: string,
  videoTrackId: string,
  refs: Array<{ sourceKind: string; sourceId: string; role: string }>,
) {
  const current = db
    .select({
      sourceKind: videoTrackReferences.sourceKind,
      sourceId: videoTrackReferences.sourceId,
      role: videoTrackReferences.role,
    })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, videoTrackId),
      ),
    )
    .orderBy(videoTrackReferences.order)
    .all();
  if (sameJson(current, refs)) return false;
  db.delete(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, videoTrackId),
      ),
    )
    .run();
  for (const [order, ref] of refs.entries()) {
    db.insert(videoTrackReferences)
      .values({ id: newId("vtr"), projectId, videoTrackId, ...ref, order })
      .run();
  }
  return true;
}

/** 退役一条投影轨道的成员关系：删成员行、清轨道上的分镜与参考数组，候选与媒体保留。 */
export function detachProjectedTracks(db: RelationDb, projectId: string, trackIds: string[]) {
  if (trackIds.length === 0) return;
  db.delete(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        inArray(videoTrackStoryboards.videoTrackId, trackIds),
      ),
    )
    .run();
  db.update(videoTracks)
    .set({ storyboardId: null, referenceAssetIds: [], updatedAt: now() })
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, trackIds)))
    .run();
}

/**
 * 删掉某个故事板在轨道侧的成员行，故事板行与它已生成的候选全部保留。
 * 用于故事板被移出轨道但媒体还要继续用的场景。
 */
export function detachProjectedStoryboardMemberships(
  db: RelationDb,
  projectId: string,
  storyboardIds: string[],
) {
  if (storyboardIds.length === 0) return;
  db.delete(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        inArray(videoTrackStoryboards.storyboardId, storyboardIds),
      ),
    )
    .run();
}

/** JSON 序列化后比较，用来判断关系集合有没有实际变化。 */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
/** 归一化项目 id：空白串等于没有项目。 */
function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/**
 * 建一条轨道：缺省值在这里补齐（时长 5 秒、`state: "idle"` 等）；`scriptEpisodeId`、
 * `storyboardId` 与音频/参考资产逐个按项目校验（音频还要求 `type = "audio"`），
 * 不通过返回 `invalid_relation`。轨道上的 `storyboardId` 是首帧分镜的反范式字段。
 */
export function createTrack(
  db: RelationDb,
  context: OperationContext,
  input: Partial<typeof videoTracks.$inferInsert> & { order: number },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (
    input.scriptEpisodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
      )
      .get()
  )
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (
    input.storyboardId &&
    !db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, input.storyboardId)))
      .get()
  )
    return domainFailure("invalid_relation", "Storyboard does not belong to project");
  if (
    input.audioAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id), eq(assets.type, "audio")))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Audio asset does not belong to project");
  if (
    input.referenceAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Reference asset does not belong to project");
  // 写入边界：优先把同名 token 落到本轨已选的参考资产上
  const mention = canonicalizeMentionFields(
    db,
    projectId,
    { prompt: input.prompt },
    { preferredIds: new Set(input.referenceAssetIds ?? []) },
  );
  const row = {
    id: input.id ?? newId("trk"),
    projectId,
    scriptEpisodeId: input.scriptEpisodeId ?? null,
    order: input.order,
    storyboardId: input.storyboardId ?? null,
    prompt: mention.fields.prompt ?? "",
    referenceAssetIds: input.referenceAssetIds ?? [],
    storyboardImagePath: input.storyboardImagePath ?? null,
    lastFrameImagePath: input.lastFrameImagePath ?? null,
    durationSec: input.durationSec ?? 5,
    model: input.model ?? null,
    aspectRatio: input.aspectRatio ?? null,
    resolution: input.resolution ?? null,
    selectedCandidateId: input.selectedCandidateId ?? null,
    state: input.state ?? "idle",
    failureReason: input.failureReason ?? null,
    audioAssetIds: input.audioAssetIds ?? [],
    createdAt: input.createdAt ?? now(),
    updatedAt: input.updatedAt ?? now(),
  };
  db.insert(videoTracks).values(row).run();
  return domainSuccess(row, [projectChange("video_tracks", { projectId, objectId: row.id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/** 轨道时长（秒）夹到 `[minSec, maxSec]`；上下限来自所选视频模型声明的时长。 */
export function clampTrackDurationSec(
  durationSec: number,
  limits: { minSec: number; maxSec: number },
): number {
  return Math.min(limits.maxSec, Math.max(limits.minSec, durationSec));
}

export interface TrackDurationAdjustment {
  trackId: string;
  fromSec: number;
  toSec: number;
}

/**
 * 提交视频生成前，把每条轨的时长夹进所选模型的时长范围，返回真正被改动的轨（调整清单）。
 *
 * 为什么在这里：时长越界原先要到 worker 编译请求时才以 `out_of_range` 失败，用户只看到一条
 * 失败任务；入队前夹取并把调整告知界面，轨道自己的 `durationSec` 也随之对齐，重试不再越界。
 * 范围内的轨道不写库、不出现在清单里；不存在的轨道静默跳过。
 */
export function clampTracksDurationToModel(
  db: RelationDb,
  context: OperationContext,
  entries: ReadonlyArray<{ trackId: string; minSec: number; maxSec: number }>,
): TrackDurationAdjustment[] {
  const projectId = projectIdFrom(context);
  if (!projectId) return [];
  const adjustments: TrackDurationAdjustment[] = [];
  for (const entry of entries) {
    const current = db
      .select({ durationSec: videoTracks.durationSec })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, entry.trackId)))
      .get();
    if (!current) continue;
    const toSec = clampTrackDurationSec(current.durationSec, entry);
    if (toSec === current.durationSec) continue;
    const result = updateTrack(db, context, entry.trackId, { durationSec: toSec });
    if (result.ok)
      adjustments.push({ trackId: entry.trackId, fromSec: current.durationSec, toSec });
  }
  return adjustments;
}

/**
 * 更新一条轨道。id、`projectId`、`createdAt` 不参与更新（从 patch 里剔除）。
 *
 * 守卫：换 `selectedCandidateId` 且来源不是任务或恢复时必须走连续性视觉门 —— 人直接选一个
 * 别的候选会被拒（`invalid_transition`），因为那条路径没有跑过连续性检查。
 * 副作用：选中的是成功且带文件的候选、而轨道还不是成功态时，先经
 * `transitionTrackGeneration`（`recover`）把轨道推到成功，再写 patch；这一步已经写过的字段不会
 * 在下面重复写。`hasPatchChanges` 判定无变化时返回 `reused`，不更新时间戳。
 */
export function updateTrack(
  db: RelationDb,
  context: OperationContext,
  id: string,
  patch: Partial<typeof videoTracks.$inferInsert>,
) {
  return applyTrackUpdate(db, context, id, patch, false);
}

/** 采用视频候选的依据：门自动通过 / 旧候选无证据可查 / 人工批准（必须带审核人与理由）。 */
export type TrackAdoptionBasis =
  | { kind: "gate_pass" }
  | { kind: "legacy_unverifiable" }
  | { kind: "manual_gate_decision"; reviewerId: string; reason: string };

/**
 * 人工采用一个视频候选（换 `selectedCandidateId`）。这是 `updateTrack` 守卫之外唯一放行的通道：
 * 守卫本身不放宽（`api` 来源直接 PATCH 仍是 `invalid_transition`），本命令要求调用方给出采用依据——
 * 门已通过，或门没通过但人工批准已记入门运行（`manual_gate_decision` 必须带审核人与理由）。
 * 前置：actor 为 `user`；候选属于该轨、成功且有文件。门判定与人工决定的写入归调用路由，本命令只验依据非空。
 */
export function adoptTrackCandidate(
  db: RelationDb,
  context: OperationContext,
  trackId: string,
  candidateId: string,
  basis: TrackAdoptionBasis,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (context.actor !== "user")
    return domainFailure("invalid_input", "Adopting a video candidate requires a user actor");
  if (basis.kind === "manual_gate_decision" && (!basis.reviewerId.trim() || !basis.reason.trim()))
    return domainFailure("invalid_input", "A manual adoption requires reviewerId and reason");
  const candidate = db
    .select({ state: videoCandidates.state, filePath: videoCandidates.filePath })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.id, candidateId),
      ),
    )
    .get();
  if (!candidate) {
    // 轨道本身不存在（或属于别的项目）优先报 not_found，与 updateTrack 一致。
    const track = db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
      .get();
    return track
      ? domainFailure("invalid_relation", "Candidate does not belong to track")
      : domainFailure("not_found", "Video track not found");
  }
  if (candidate.state !== "succeeded" || !candidate.filePath)
    return domainFailure("invalid_input", "Candidate is not adoptable");
  return applyTrackUpdate(db, context, trackId, { selectedCandidateId: candidateId }, true);
}

function applyTrackUpdate(
  db: RelationDb,
  context: OperationContext,
  id: string,
  patch: Partial<typeof videoTracks.$inferInsert>,
  selectionAuthorized: boolean,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  let current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Video track not found");
  if (
    patch.selectedCandidateId &&
    patch.selectedCandidateId !== current.selectedCandidateId &&
    !selectionAuthorized &&
    context.source !== "task" &&
    context.source !== "recovery"
  ) {
    return domainFailure(
      "invalid_transition",
      "Video candidate selection must pass the continuity visual gate",
    );
  }
  let recovered = false;
  if (patch.selectedCandidateId) {
    const candidate = db
      .select({
        id: videoCandidates.id,
        state: videoCandidates.state,
        filePath: videoCandidates.filePath,
      })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          eq(videoCandidates.trackId, id),
          eq(videoCandidates.id, patch.selectedCandidateId),
        ),
      )
      .get();
    if (!candidate) return domainFailure("invalid_relation", "Candidate does not belong to track");
    if (
      candidate.state === "succeeded" &&
      candidate.filePath &&
      current.state !== "succeeded" &&
      ["idle", "failed", "blocked", "expired", "generating"].includes(current.state)
    ) {
      const transition = transitionTrackGeneration(db, context, id, "recover", {
        selectedCandidateId: candidate.id,
      });
      if (!transition.ok) return transition;
      current = transition.value;
      recovered = true;
    }
  }
  const { id: _id, projectId: _project, createdAt: _created, ...values } = patch;
  const mention = canonicalizeMentionFields(
    db,
    projectId,
    { prompt: values.prompt },
    { preferredIds: trackReferenceIds(db, projectId, id, values.referenceAssetIds) },
  );
  if (values.prompt !== undefined) values.prompt = mention.fields.prompt ?? "";
  if (!hasPatchChanges(current, values))
    return domainSuccess(current, [], recovered ? {} : { reused: true });
  db.update(videoTracks)
    .set({ ...values, updatedAt: now() })
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .run();
  const value = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Video track disappeared after update");
  return domainSuccess(value, [projectChange("video_tracks", { projectId, objectId: id })], {
    details: mentionIssueDetails(mention.issues),
  });
}

/** 本轨已关联的资产 id：参考关系表里的资产 / 衍生资产行，加上本次补丁带来的参考资产。 */
function trackReferenceIds(
  db: RelationDb,
  projectId: string,
  trackId: string,
  patched: string[] | undefined,
): Set<string> {
  const rows = db
    .select({
      sourceId: videoTrackReferences.sourceId,
      sourceKind: videoTrackReferences.sourceKind,
    })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, trackId),
      ),
    )
    .all();
  return new Set([
    ...rows
      .filter((row) => row.sourceKind === "asset" || row.sourceKind === "derived_asset")
      .map((row) => row.sourceId),
    ...(patched ?? []),
  ]);
}

/**
 * 启动修复：把「选中了成功候选但轨道状态还是非成功」的历史行补齐。
 * 只对成功且带真实文件的候选生效，其他行原样不动；返回修复的条数。
 */
export function repairSelectedVideoTrackStates(db: RelationDb): number {
  let recovered = 0;
  for (const track of db.select().from(videoTracks).all()) {
    if (!track.selectedCandidateId || track.state === "succeeded") continue;
    const result = updateTrack(
      db,
      {
        projectId: track.projectId,
        actor: "system",
        source: "maintenance",
        operationId: newId("op"),
      },
      track.id,
      { selectedCandidateId: track.selectedCandidateId },
    );
    if (result.ok && result.value.state === "succeeded") recovered += 1;
  }
  return recovered;
}

/** 分镜 id 是否都属于本项目；逐个查，任一不在就 false。 */
function validateStoryboards(db: RelationDb, projectId: string, ids: string[]) {
  for (const id of ids)
    if (
      !db
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
        .get()
    )
      return false;
  return true;
}

/**
 * 整体替换轨道的分镜成员（入参去重，顺序即 `order`），并把 `storyboardId` 反范式成第一个成员或
 * null。
 *
 * 修订守卫：轨道属于剧集时，真有变化就在同一事务里先 `snapshotEpisodeBeforeMutation`
 * （`bulk_edit`，带 `context.expectedVersion`）；如果内容与当前完全一致，则只
 * `checkEpisodeRevisionVersion` 校验版本后返回 `reused` —— 不能为一次没有变化的写产生新修订。
 * 事务内顺序：校验轨道与分镜 → 修订 → 删旧成员行 → 插新成员行 → 更新轨道（按 `changes` 确认轨道
 * 没被删掉，否则抛 {@link RelationMutationAbort} 回滚）。
 */
export function replaceTrackStoryboards(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  storyboardIds: string[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const unique = [...new Set(storyboardIds)];
  try {
    return withRelationTransaction(db, (tx) => {
      const track = tx
        .select()
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .get();
      if (!track) return domainFailure("not_found", "Video track not found");
      if (!validateStoryboards(tx, projectId, unique))
        return domainFailure("invalid_relation", "Storyboard does not belong to project");
      const current = tx
        .select({ storyboardId: videoTrackStoryboards.storyboardId })
        .from(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
        .orderBy(asc(videoTrackStoryboards.order))
        .all()
        .map((row) => row.storyboardId);
      if (sameJson(current, unique) && track.storyboardId === (unique[0] ?? null)) {
        if (track.scriptEpisodeId) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            track.scriptEpisodeId,
            context.expectedVersion,
          );
          if (!checked.ok) return checked;
        }
        return domainSuccess({ count: unique.length, storyboardIds: unique }, [], { reused: true });
      }
      if (track.scriptEpisodeId) {
        const revision = snapshotEpisodeBeforeMutation(tx, projectId, track.scriptEpisodeId, {
          reason: "bulk_edit",
          expectedVersion: context.expectedVersion,
        });
        if (!revision.ok) return revision;
      }
      tx.delete(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
        .run();
      for (const [order, storyboardId] of unique.entries())
        tx.insert(videoTrackStoryboards)
          .values({ id: newId("vts"), projectId, videoTrackId, storyboardId, order })
          .run();
      const update = tx
        .update(videoTracks)
        .set({ storyboardId: unique[0] ?? null, updatedAt: now() })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .run();
      if (update.changes !== 1)
        throw new RelationMutationAbort(
          domainFailure("operation_failed", "Video track disappeared"),
        );
      return domainSuccess({ count: unique.length, storyboardIds: unique }, [
        projectChange("video_tracks", { projectId, objectId: videoTrackId }),
      ]);
    });
  } catch (error) {
    if (error instanceof RelationMutationAbort) return error.failure;
    throw error;
  }
}

/**
 * 参考来源是否存在于本项目：`asset` 查基础资产，`audio` 查 `type = "audio"` 的基础资产，
 * `derived_asset` 查衍生资产，`storyboard_image` 查故事板；其他 `sourceKind` 一律不认。
 */
function validReference(db: RelationDb, projectId: string, ref: Reference) {
  if (ref.sourceKind === "asset" || ref.sourceKind === "audio")
    return Boolean(
      db
        .select({ id: assets.id, type: assets.type })
        .from(assets)
        .where(
          and(
            eq(assets.projectId, projectId),
            eq(assets.id, ref.sourceId),
            ...(ref.sourceKind === "audio" ? [eq(assets.type, "audio")] : []),
          ),
        )
        .get(),
    );
  if (ref.sourceKind === "derived_asset")
    return Boolean(
      db
        .select({ id: derivedAssets.id })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, ref.sourceId)))
        .get(),
    );
  if (ref.sourceKind === "storyboard_image")
    return Boolean(
      db
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, ref.sourceId)))
        .get(),
    );
  return false;
}

/**
 * 整体替换轨道的参考引用（先按 `sourceKind` + `sourceId` + `role` 三元组去重，`role` 缺省是
 * `reference_image`），并把 `referenceAssetIds` 与 `audioAssetIds` 反范式回轨道行。
 *
 * 修订守卫与事务顺序同 {@link replaceTrackStoryboards}：内容没变时只校验版本并返回 `reused`；
 * 有变化就先快照修订、再删旧引用行、插新引用行、最后更新轨道。
 */
export function replaceTrackReferences(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  refs: Reference[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const unique = refs.filter(
    (ref, index) =>
      refs.findIndex(
        (candidate) =>
          candidate.sourceKind === ref.sourceKind &&
          candidate.sourceId === ref.sourceId &&
          (candidate.role ?? "reference_image") === (ref.role ?? "reference_image"),
      ) === index,
  );
  const normalized = unique.map((ref) => ({
    sourceKind: ref.sourceKind,
    sourceId: ref.sourceId,
    role: ref.role ?? "reference_image",
  }));
  try {
    return withRelationTransaction(db, (tx) => {
      const track = tx
        .select()
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .get();
      if (!track) return domainFailure("not_found", "Video track not found");
      if (unique.some((ref) => !validReference(tx, projectId, ref)))
        return domainFailure("invalid_relation", "Track reference does not belong to project");
      const current = tx
        .select({
          sourceKind: videoTrackReferences.sourceKind,
          sourceId: videoTrackReferences.sourceId,
          role: videoTrackReferences.role,
        })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
        .orderBy(asc(videoTrackReferences.order))
        .all();
      const referenceAssetIds = normalized
        .filter((ref) => ref.sourceKind === "asset" || ref.sourceKind === "derived_asset")
        .map((ref) => ref.sourceId);
      const audioAssetIds = normalized
        .filter((ref) => ref.sourceKind === "audio")
        .map((ref) => ref.sourceId);
      if (
        sameJson(current, normalized) &&
        sameJson(track.referenceAssetIds, referenceAssetIds) &&
        sameJson(track.audioAssetIds, audioAssetIds)
      ) {
        if (track.scriptEpisodeId) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            track.scriptEpisodeId,
            context.expectedVersion,
          );
          if (!checked.ok) return checked;
        }
        return domainSuccess({ count: unique.length, refs: unique }, [], { reused: true });
      }
      if (track.scriptEpisodeId) {
        const revision = snapshotEpisodeBeforeMutation(tx, projectId, track.scriptEpisodeId, {
          reason: "bulk_edit",
          expectedVersion: context.expectedVersion,
        });
        if (!revision.ok) return revision;
      }
      tx.delete(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
        .run();
      for (const [order, ref] of normalized.entries())
        tx.insert(videoTrackReferences)
          .values({ id: newId("vtr"), projectId, videoTrackId, ...ref, order })
          .run();
      const update = tx
        .update(videoTracks)
        .set({ referenceAssetIds, audioAssetIds, updatedAt: now() })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
        .run();
      if (update.changes !== 1)
        throw new RelationMutationAbort(
          domainFailure("operation_failed", "Video track disappeared"),
        );
      return domainSuccess({ count: unique.length, refs: unique }, [
        projectChange("video_tracks", { projectId, objectId: videoTrackId }),
      ]);
    });
  } catch (error) {
    if (error instanceof RelationMutationAbort) return error.failure;
    throw error;
  }
}

/**
 * 只增改连续性产出的末帧产物引用，刻意不走 {@link replaceTrackReferences}：分镜、角色身份、
 * 关键帧、音频与调用方显式加的末帧引用都保持原样。
 *
 * 前置：三个入参都要非空；来源候选必须属于该轨道且 `state = "succeeded"`；它还必须是该轨道
 * 最新一条成功候选，且 `inputFingerprint` 与传入指纹一致（候选没记指纹时按一致处理），
 * 否则返回 `version_conflict`（`Last-frame source candidate is stale`）—— 旧的末帧不能覆盖新的。
 * 已有 `artifact` + `last_frame` 引用就改它，没有就追加到末尾（`order` 取当前最大值 +1）。
 */
export function upsertLastFrameReference(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  input: LastFrameReferenceInput,
) {
  const projectId = projectIdFrom(context);
  if (
    !projectId ||
    !input.artifactPath.trim() ||
    !input.sourceCandidateId.trim() ||
    !input.sourceFingerprint.trim()
  ) {
    return domainFailure(
      "invalid_input",
      "projectId, artifactPath, sourceCandidateId and sourceFingerprint are required",
    );
  }
  return withRelationTransaction(db, (tx) => {
    const track = tx
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
      .get();
    if (!track) return domainFailure("not_found", "Video track not found");
    const candidate = tx
      .select({
        id: videoCandidates.id,
        inputFingerprint: videoCandidates.inputFingerprint,
      })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          eq(videoCandidates.trackId, videoTrackId),
          eq(videoCandidates.id, input.sourceCandidateId),
          eq(videoCandidates.state, "succeeded"),
        ),
      )
      .get();
    const latestCandidate = tx
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          eq(videoCandidates.trackId, videoTrackId),
          eq(videoCandidates.state, "succeeded"),
        ),
      )
      .orderBy(desc(videoCandidates.createdAt), desc(videoCandidates.id))
      .get();
    if (
      !candidate ||
      latestCandidate?.id !== candidate.id ||
      (candidate.inputFingerprint !== null &&
        candidate.inputFingerprint !== input.sourceFingerprint)
    ) {
      return domainFailure("version_conflict", "Last-frame source candidate is stale");
    }
    const segmentNote = JSON.stringify({
      sourceCandidateId: input.sourceCandidateId,
      sourceFingerprint: input.sourceFingerprint,
    });
    const existing = tx
      .select()
      .from(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          eq(videoTrackReferences.videoTrackId, videoTrackId),
          eq(videoTrackReferences.sourceKind, "artifact"),
          eq(videoTrackReferences.role, "last_frame"),
        ),
      )
      .get();
    if (existing) {
      tx.update(videoTrackReferences)
        .set({ sourceId: input.artifactPath, segmentNote })
        .where(eq(videoTrackReferences.id, existing.id))
        .run();
    } else {
      const maxOrder = tx
        .select({ order: videoTrackReferences.order })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
        .orderBy(desc(videoTrackReferences.order))
        .get()?.order;
      tx.insert(videoTrackReferences)
        .values({
          id: newId("vtr"),
          projectId,
          videoTrackId,
          sourceKind: "artifact",
          sourceId: input.artifactPath,
          role: "last_frame",
          order: (maxOrder ?? -1) + 1,
          segmentNote,
        })
        .run();
    }
    return domainSuccess(
      {
        artifactPath: input.artifactPath,
        sourceCandidateId: input.sourceCandidateId,
        sourceFingerprint: input.sourceFingerprint,
      },
      [projectChange("video_tracks", { projectId, objectId: videoTrackId })],
    );
  });
}

/**
 * 整体替换轨道的关键帧引用（`role = "keyframe"`），只删这一类引用，不动其他角色。
 *
 * 前置：最多 10 个关键帧、每帧 `holdSec` 是 1～6 的有限数（秒）—— 与 `KeyframeEditor` 的输入
 * 范围一致（它把值夹在 1～6、到 10 个就禁用新增；上限的产品理由未核实）；每个来源都要在本项目里
 * 能查到，否则 `invalid_relation`。顺序即数组下标。
 */
export function replaceTrackKeyframes(
  db: RelationDb,
  context: OperationContext,
  videoTrackId: string,
  keyframes: Keyframe[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (keyframes.length > 10)
    return domainFailure("invalid_input", "At most 10 keyframes are allowed");
  // 停留时长下限 1 秒、上限 6 秒，与前端关键帧编辑器的输入范围同口径。
  if (
    keyframes.some(
      (frame) => !Number.isFinite(frame.holdSec) || frame.holdSec < 1 || frame.holdSec > 6,
    )
  )
    return domainFailure("invalid_input", "Keyframe holdSec must be between 1 and 6 seconds");
  return withRelationTransaction(db, (tx) => {
    const track = tx
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
      .get();
    if (!track) return domainFailure("not_found", "Video track not found");
    if (keyframes.some((frame) => !validReference(tx, projectId, frame)))
      return domainFailure("invalid_relation", "Keyframe source does not belong to project");
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.videoTrackId, videoTrackId),
          eq(videoTrackReferences.role, "keyframe"),
        ),
      )
      .run();
    for (const [order, frame] of keyframes.entries()) {
      tx.insert(videoTrackReferences)
        .values({
          id: newId("vtr"),
          projectId,
          videoTrackId,
          sourceKind: frame.sourceKind,
          sourceId: frame.sourceId,
          role: "keyframe",
          order,
          holdSec: frame.holdSec,
          segmentNote: frame.segmentNote ?? "",
        })
        .run();
    }
    return domainSuccess({ count: keyframes.length, keyframes }, [
      projectChange("video_tracks", { projectId, objectId: videoTrackId }),
    ]);
  });
}

/**
 * 把一个成功候选回填到另一条轨道上（同剧集内复用成片）。
 *
 * 幂等：按 `(目标轨, 来源候选)` 判重，已有回填行时直接返回它（`reused`）。
 * 前置：来源候选必须属于本项目且属于同剧集的一条轨道，且 `state = "succeeded"` 并有文件路径，
 * 否则 `candidate_not_backfillable`。
 * 媒体不可变：新行直接引用来源候选的 `filePath`，不复制字节；`remote*` 与恢复字段清空、
 * `inputFingerprint` 记 null、`origin` 记 `backfilled` —— 这是一条本地已完成的候选，不该被
 * 远端恢复流程再认领。宽高比或分辨率与目标轨不一致时只回一条 `warning`，照常回填。
 */
export function backfillCandidate(
  db: RelationDb,
  context: OperationContext,
  targetTrackId: string,
  sourceCandidateId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId || !sourceCandidateId.trim())
    return domainFailure("invalid_input", "projectId and sourceCandidateId are required");
  return withRelationTransaction(db, (tx) => {
    const target = tx
      .select()
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, targetTrackId)))
      .get();
    if (!target) return domainFailure("not_found", "Target video track not found");
    const source = tx
      .select()
      .from(videoCandidates)
      .where(
        and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, sourceCandidateId)),
      )
      .get();
    if (!source)
      return domainFailure("invalid_relation", "Source candidate does not belong to project");
    const sourceTrack = tx
      .select()
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, source.trackId)))
      .get();
    if (!sourceTrack || sourceTrack.scriptEpisodeId !== target.scriptEpisodeId)
      return domainFailure(
        "candidate_not_backfillable",
        "Candidate must belong to the same script episode",
      );
    if (source.state !== "succeeded" || !source.filePath)
      return domainFailure(
        "candidate_not_backfillable",
        "Only succeeded candidates with media can be backfilled",
      );
    const existing = tx
      .select()
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.trackId, targetTrackId),
          eq(videoCandidates.sourceCandidateId, sourceCandidateId),
        ),
      )
      .get();
    if (existing)
      return domainSuccess(
        { candidate: existing, warning: aspectWarning(target, sourceTrack) },
        [],
        { reused: true },
      );
    const candidate = {
      id: newId("vc"),
      trackId: targetTrackId,
      projectId,
      filePath: source.filePath,
      taskId: null,
      remoteProviderId: source.remoteProviderId,
      remoteModel: source.remoteModel,
      remoteJobId: null,
      remoteState: "succeeded",
      recoveryState: "none",
      remoteSubmittedAt: null,
      lastPolledAt: null,
      recoverAfter: null,
      inputFingerprint: null,
      state: "succeeded",
      errorReason: null,
      durationSec: source.durationSec,
      origin: "backfilled",
      sourceCandidateId,
      sourceTrackId: source.trackId,
      createdAt: now(),
    };
    tx.insert(videoCandidates).values(candidate).run();
    return domainSuccess({ candidate, warning: aspectWarning(target, sourceTrack) }, [
      projectChange("video_tracks", { projectId, objectId: targetTrackId }),
    ]);
  });
}

/** 回填后给调用方的提示：画幅或分辨率与目标轨不同；两者都不同只提示画幅；一致时 undefined。 */
function aspectWarning(
  target: typeof videoTracks.$inferSelect,
  source: typeof videoTracks.$inferSelect,
) {
  return target.aspectRatio && source.aspectRatio && target.aspectRatio !== source.aspectRatio
    ? "Source candidate aspect ratio differs from target track"
    : target.resolution && source.resolution && target.resolution !== source.resolution
      ? "Source candidate resolution differs from target track"
      : undefined;
}

/**
 * 需要时才开事务：普通连接自己开一个，事务句柄直接复用。
 * 画布建节点已经在事务里跑，SQLite 又不支持嵌套事务，这里必须复用外层句柄。
 */
function withRelationTransaction<T>(db: RelationDb, callback: (tx: RelationDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalRelationDb).transaction(callback);
  }
  // 画布建节点已经在事务里跑。SQLite 不支持嵌套事务，复用外层的事务对象。
  return callback(db);
}

/**
 * 删除一批轨道：级联清理由 `deleteVideoTrackRows`（`mediaMutations`）负责，它会取消相关任务
 * 并清理候选与媒体。这里只做项目范围收窄和结果包装，返回删除条数。
 */
export function deleteTracks(
  db: MuvkaDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteVideoTrackRows(db, projectId, ids, taskCenter) }, [
    projectChange("video_tracks", { projectId }),
  ]);
}

/** 可恢复的轨道行：只含作者态字段，生成结果（图片路径、选中候选、状态）不在快照里。 */
export interface RestorableTrackRow {
  id: string;
  order: number;
  storyboardId: string | null;
  prompt: string;
  referenceAssetIds: string[];
  /** 时长，单位秒。 */
  durationSec: number;
  model: string | null;
  aspectRatio: string | null;
  resolution: string | null;
  audioAssetIds: string[];
}

/** 轨道-分镜成员行的快照；`order` 决定成片拼接顺序。 */
export interface RestorableTrackStoryboardRow {
  id: string;
  videoTrackId: string;
  storyboardId: string;
  order: number;
}

/** 轨道参考引用行的快照；`sourceKind` + `sourceId` + `role` 唯一确定一条引用。 */
export interface RestorableTrackReferenceRow {
  id: string;
  videoTrackId: string;
  sourceKind: string;
  sourceId: string;
  role: string;
  order: number;
}

/**
 * 在一个由调用方持有的事务里清掉某剧集的轨道聚合：逐条删除候选、成员行、参考行与轨道行。
 * 这是本模块里唯一会删候选行的入口（恢复前的清场），顺序从子表到主表。
 */
export function clearEpisodeTracksForRestore(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const ids = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)))
    .all()
    .map((row) => row.id);
  for (const id of ids) {
    db.delete(videoCandidates).where(eq(videoCandidates.trackId, id)).run();
    db.delete(videoTrackStoryboards).where(eq(videoTrackStoryboards.videoTrackId, id)).run();
    db.delete(videoTrackReferences).where(eq(videoTrackReferences.videoTrackId, id)).run();
    db.delete(videoTracks).where(eq(videoTracks.id, id)).run();
  }
  return domainSuccess({ count: ids.length }, [projectChange("video_tracks", { projectId })]);
}

/**
 * 在故事板之后恢复剧集的轨道：插入快照行并把所有生成态重置（图片路径、选中候选、状态、
 * 失败原因），因为快照里本来就不带生成结果。
 * 快照 id 必须唯一，成员行与参考行都要挂在快照里的轨道上，否则 `invalid_relation`。
 */
export function restoreEpisodeTracks(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
  rows: RestorableTrackRow[],
  storyboardRows: RestorableTrackStoryboardRow[],
  referenceRows: RestorableTrackReferenceRow[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const trackIds = new Set(rows.map((row) => row.id));
  if (
    trackIds.size !== rows.length ||
    storyboardRows.some((row) => !trackIds.has(row.videoTrackId)) ||
    referenceRows.some((row) => !trackIds.has(row.videoTrackId))
  ) {
    return domainFailure("invalid_relation", "Snapshot track relations are invalid");
  }
  const timestamp = now();
  const issues = { unresolved: [] as string[], ambiguous: [] as string[] };
  for (const original of rows) {
    // 历史快照里的名称 token 在恢复时规范为 id（快照本身 append-only，不改写）
    const mention = canonicalizeMentionFields(
      db,
      projectId,
      { prompt: original.prompt },
      {
        preferredIds: new Set(
          referenceRows
            .filter((ref) => ref.videoTrackId === original.id)
            .map((ref) => ref.sourceId),
        ),
      },
    );
    for (const token of mention.issues.unresolved)
      if (!issues.unresolved.includes(token)) issues.unresolved.push(token);
    for (const token of mention.issues.ambiguous)
      if (!issues.ambiguous.includes(token)) issues.ambiguous.push(token);
    const row = { ...original, prompt: mention.fields.prompt ?? original.prompt };
    db.insert(videoTracks)
      .values({
        ...row,
        projectId,
        scriptEpisodeId: episodeId,
        storyboardImagePath: null,
        lastFrameImagePath: null,
        selectedCandidateId: null,
        state: "idle",
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  for (const row of storyboardRows)
    db.insert(videoTrackStoryboards)
      .values({ ...row, projectId })
      .run();
  for (const row of referenceRows)
    db.insert(videoTrackReferences)
      .values({ ...row, projectId })
      .run();
  return domainSuccess(
    { count: rows.length },
    [projectChange("video_tracks", { projectId, scriptEpisodeId: episodeId })],
    { details: mentionIssueDetails(issues) },
  );
}
