/**
 * 生产媒体层的行级删除 owner：资产、衍生资产、分镜、视频轨，以及它们带走的关联行。
 *
 * 数据通道：`dataObjects` 下的 command（资产/分镜/轨）与 canvas、agent 入口 → 本模块 → 业务表与 join 表。
 * 边界：只删数据库行（join 行与候选行一起），不碰磁盘字节；媒体文件与版本的回收由媒体版本 GC 负责，
 * 本模块不复制、不移动、不删除文件。
 * 不变量：
 *   1. 所有删除都用 `projectId` 收窄，传入其他项目的 id 只会被静默过滤；
 *   2. join 行（`storyboardAssets`、`videoTrackReferences`）是归属真相，删完要重建
 *      `storyboards.relatedAssetIds` 与 `videoTracks.referenceAssetIds`/`audioAssetIds` 这两个反范式投影；
 *   3. 媒体版本不可变由 `dataObjects/mediaVersionCommands.ts` 与 `dataObjects/mediaMembershipCommands.ts`
 *      负责——版本只追加、纠错写新版本、归档到项目只加 membership 不复制字节；本模块的删除不改变这个规则。
 * 时序：删除前先取消这些对象上 pending/running 的任务，否则 worker 会把结果写回已删行。
 *
 * 原生音画（H3、Seedance 音视频合一模型）的候选删除见文件末尾：音轨内嵌在视频里，
 * 没有独立的音频候选，只需清掉指向候选的音频引用。
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */
import {
  type DbTransaction,
  type MarkArtLandDb,
  assets,
  audioBindings,
  derivedAssets,
  mediaCandidates,
  scriptEpisodeAssets,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq, inArray, or } from "drizzle-orm";

/** 可被删除的业务对象类别；与任务中心的 `relatedObject.kind` 对齐。 */
type MediaObjectKind = "asset" | "derived_asset" | "storyboard" | "video_track";

/** 只用三种写操作，便于事务客户端与主库共用同一批 helper。 */
type MediaMutationDb = Pick<MarkArtLandDb, "delete" | "select" | "update">;

/** 去空、去重；保留首次出现的顺序，删除计数与传入顺序无关。 */
function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

/**
 * 取消这些对象上还在排队或运行的任务，避免 worker 完成后把结果写回已删的行。
 *
 * `taskCenter` 未注入时整段跳过（测试与只读维护路径没有任务中心）。
 * 匹配靠任务的 `relatedObject`（`kind:id`），所以同一对象上不同任务类型都会被取消。
 */
function cancelActiveTasks(
  taskCenter: TaskCenter | undefined,
  projectId: string,
  refs: { kind: MediaObjectKind; id: string }[],
): void {
  if (!taskCenter || refs.length === 0) return;
  const keys = new Set(refs.map((ref) => `${ref.kind}:${ref.id}`));
  for (const task of taskCenter.list(projectId, ["pending", "running"])) {
    if (task.relatedObject && keys.has(`${task.relatedObject.kind}:${task.relatedObject.id}`)) {
      taskCenter.cancel(task.id);
    }
  }
}

/**
 * 按 join 行重建分镜的反范式资产列表。join 行（`storyboardAssets`）是真相，
 * `storyboards.relatedAssetIds` 只是投影；顺序取 join 行的 `order` 列（参考图顺序）。
 */
function syncStoryboardAssetIds(
  db: MediaMutationDb,
  projectId: string,
  storyboardIds: string[],
): void {
  for (const storyboardId of uniqueIds(storyboardIds)) {
    const refs = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, storyboardId),
        ),
      )
      .orderBy(storyboardAssets.order)
      .all();
    db.update(storyboards)
      .set({ relatedAssetIds: refs.map((ref) => ref.assetId) })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
      .run();
  }
}

/**
 * 按 join 行重建视频轨的反范式引用列表：`asset`/`derived_asset` 来源进 `referenceAssetIds`，
 * `audio` 来源进 `audioAssetIds`；顺序同样取 join 行的 `order`。
 */
function syncTrackReferenceIds(db: MediaMutationDb, projectId: string, trackIds: string[]): void {
  for (const trackId of uniqueIds(trackIds)) {
    const refs = db
      .select({
        sourceKind: videoTrackReferences.sourceKind,
        sourceId: videoTrackReferences.sourceId,
      })
      .from(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          eq(videoTrackReferences.videoTrackId, trackId),
        ),
      )
      .orderBy(videoTrackReferences.order)
      .all();
    db.update(videoTracks)
      .set({
        referenceAssetIds: refs
          .filter((ref) => ref.sourceKind === "asset" || ref.sourceKind === "derived_asset")
          .map((ref) => ref.sourceId),
        audioAssetIds: refs.filter((ref) => ref.sourceKind === "audio").map((ref) => ref.sourceId),
      })
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
      .run();
  }
}

/**
 * 删除本项目内的衍生资产（含它们的 join 行与候选行），返回实际删除的行数。
 *
 * 先取消任务再进事务；传入的 id 里不存在于本项目的会被忽略，全部无效时返回 0 且不开事务。
 * 调用方负责权限与具体入口（画布、资产路由、agent 工具）。
 */
export function deleteDerivedAssetRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: derivedAssets.id })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "derived_asset", id })),
  );

  return db.transaction((tx) => deleteDerivedAssetRowsInTransaction(tx, projectId, existing));
}

/**
 * 事务内的衍生资产级联删除。顺序有讲究：先把受影响的 join 行读出来（删完就查不到了），
 * 再删 join 行与候选行，最后删业务行，并按记录重建分镜与轨的反范式引用。
 */
function deleteDerivedAssetRowsInTransaction(
  db: MediaMutationDb,
  projectId: string,
  existing: string[],
): number {
  const affectedBoards = db
    .select({ storyboardId: storyboardAssets.storyboardId })
    .from(storyboardAssets)
    .where(
      and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
    )
    .all()
    .map((row) => row.storyboardId);
  const affectedTracks = db
    .select({ videoTrackId: videoTrackReferences.videoTrackId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(videoTrackReferences.sourceId, existing),
      ),
    )
    .all()
    .map((row) => row.videoTrackId);
  db.delete(storyboardAssets)
    .where(
      and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
    )
    .run();
  db.delete(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        inArray(scriptEpisodeAssets.assetId, existing),
      ),
    )
    .run();
  db.delete(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(videoTrackReferences.sourceId, existing),
      ),
    )
    .run();
  db.delete(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "derived_asset"),
        inArray(mediaCandidates.targetId, existing),
      ),
    )
    .run();
  db.delete(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, existing)))
    .run();
  syncStoryboardAssetIds(db, projectId, affectedBoards);
  syncTrackReferenceIds(db, projectId, affectedTracks);
  return existing.length;
}

/**
 * 删除本项目内的资产，返回删除的资产行数；以 `baseAssetId` 引用它们的衍生资产一并删除。
 *
 * 单个事务内先走衍生资产的级联，再删资产本体的 join 行、`audioBindings`（两个方向：
 * 角色资产与音频资产都可能指向被删行）、候选行，最后删资产行；事务外先取消涉及的任务。
 * 传入 id 中不属于本项目的会被忽略。
 */
export function deleteAssetRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), inArray(assets.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  const derived = db
    .select({ id: derivedAssets.id })
    .from(derivedAssets)
    .where(
      and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.baseAssetId, existing)),
    )
    .all()
    .map((row) => row.id);
  cancelActiveTasks(taskCenter, projectId, [
    ...existing.map((id) => ({ kind: "asset" as const, id })),
    ...derived.map((id) => ({ kind: "derived_asset" as const, id })),
  ]);

  db.transaction((tx) => {
    deleteDerivedAssetRowsInTransaction(tx, projectId, derived);
    const affectedBoards = tx
      .select({ storyboardId: storyboardAssets.storyboardId })
      .from(storyboardAssets)
      .where(
        and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
      )
      .all()
      .map((row) => row.storyboardId);
    const affectedTracks = tx
      .select({ videoTrackId: videoTrackReferences.videoTrackId })
      .from(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .all()
      .map((row) => row.videoTrackId);
    tx.delete(storyboardAssets)
      .where(
        and(eq(storyboardAssets.projectId, projectId), inArray(storyboardAssets.assetId, existing)),
      )
      .run();
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          inArray(scriptEpisodeAssets.assetId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .run();
    tx.delete(audioBindings)
      .where(
        and(
          eq(audioBindings.projectId, projectId),
          or(
            inArray(audioBindings.characterAssetId, existing),
            inArray(audioBindings.audioAssetId, existing),
          ),
        ),
      )
      .run();
    tx.delete(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "asset"),
          inArray(mediaCandidates.targetId, existing),
        ),
      )
      .run();
    tx.delete(assets)
      .where(and(eq(assets.projectId, projectId), inArray(assets.id, existing)))
      .run();
    syncStoryboardAssetIds(tx, projectId, affectedBoards);
    syncTrackReferenceIds(tx, projectId, affectedTracks);
  });
  return existing.length;
}

/**
 * 删除本项目内的分镜，返回删除的行数。
 *
 * 事务内删 join 行（`storyboardAssets`、`videoTrackStoryboards`）、轨引用（只匹配
 * `sourceKind = storyboard_image` 的行）与分镜候选，然后收拾受影响的轨：把 `storyboardId` 改成剩余
 * 分镜里顺序最靠前的那条；一条都不剩时同时清掉 `storyboardImagePath`，避免轨仍指向已删图片。
 */
export function deleteStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "storyboard", id })),
  );

  db.transaction((tx) => {
    const affectedTracks = tx
      .select({ videoTrackId: videoTrackStoryboards.videoTrackId })
      .from(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.storyboardId, existing),
        ),
      )
      .all()
      .map((row) => row.videoTrackId);
    tx.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          inArray(storyboardAssets.storyboardId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.storyboardId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          eq(videoTrackReferences.sourceKind, "storyboard_image"),
          inArray(videoTrackReferences.sourceId, existing),
        ),
      )
      .run();
    tx.delete(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "storyboard"),
          inArray(mediaCandidates.targetId, existing),
        ),
      )
      .run();
    tx.delete(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, existing)))
      .run();
    for (const trackId of uniqueIds(affectedTracks)) {
      const first = tx
        .select({ storyboardId: videoTrackStoryboards.storyboardId })
        .from(videoTrackStoryboards)
        .where(eq(videoTrackStoryboards.videoTrackId, trackId))
        .orderBy(videoTrackStoryboards.order)
        .get();
      tx.update(videoTracks)
        .set({
          storyboardId: first?.storyboardId ?? null,
          ...(first ? {} : { storyboardImagePath: null }),
        })
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
        .run();
    }
  });
  return existing.length;
}

/**
 * 删除本项目内的视频轨，返回删除的行数。
 *
 * 事务内先按轨清音频引用（`cleanupTrackAudioReferences`），再删该轨的 `videoCandidates`（含原生
 * 音画输出与历史候选）、两条 join 行（分镜归属与引用）与轨自身。
 * 候选行整批删除，不做「保留选中候选」的特殊处理——轨没了，候选也没有归属目标。
 */
export function deleteVideoTrackRows(
  db: MarkArtLandDb,
  projectId: string,
  ids: string[],
  taskCenter?: TaskCenter,
): number {
  const requested = uniqueIds(ids);
  if (requested.length === 0) return 0;
  const existing = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, requested)))
    .all()
    .map((row) => row.id);
  if (existing.length === 0) return 0;
  cancelActiveTasks(
    taskCenter,
    projectId,
    existing.map((id) => ({ kind: "video_track", id })),
  );

  db.transaction((tx) => {
    for (const trackId of existing) {
      cleanupTrackAudioReferences(tx, projectId, trackId);
    }

    tx.delete(videoCandidates)
      .where(
        and(eq(videoCandidates.projectId, projectId), inArray(videoCandidates.trackId, existing)),
      )
      .run();
    tx.delete(videoTrackStoryboards)
      .where(
        and(
          eq(videoTrackStoryboards.projectId, projectId),
          inArray(videoTrackStoryboards.videoTrackId, existing),
        ),
      )
      .run();
    tx.delete(videoTrackReferences)
      .where(
        and(
          eq(videoTrackReferences.projectId, projectId),
          inArray(videoTrackReferences.videoTrackId, existing),
        ),
      )
      .run();
    tx.delete(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, existing)))
      .run();
  });
  return existing.length;
}

/**
 * patch 里只要有一个值与当前行不同就返回 true，用于避免无变化也写库（会推动更新时间与事件）。
 * 逐键浅比较：对象/数组字段每次都是新引用，所以内容相同也会判为有变更。
 */
export function hasPatchChanges(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): boolean {
  return Object.entries(patch).some(([key, value]) => current[key] !== value);
}

// ── 原生音画候选的删除 ──────────────────────────────────────────────────────────

/**
 * 删除原生音画（H3、Seedance 音视频合一）的视频候选，返回删除的行数。
 *
 * 这类候选只有一条输出，音频内嵌在视频流里，没有独立的音频候选行；需要清理的是把它们当音频源
 * 引用的 `audioBindings`（代码按候选 id 匹配 `audioAssetId`），以及候选行本身。
 * 两个删除在同一个事务里，失败的候选清不掉时不会留下悬空绑定。
 */
export function deleteNativeAVCandidateRows(
  db: MarkArtLandDb,
  projectId: string,
  candidateIds: string[],
): number {
  const requested = uniqueIds(candidateIds);
  if (requested.length === 0) return 0;

  const existing = db
    .select({ id: videoCandidates.id, trackId: videoCandidates.trackId })
    .from(videoCandidates)
    .where(and(eq(videoCandidates.projectId, projectId), inArray(videoCandidates.id, requested)))
    .all();

  if (existing.length === 0) return 0;

  db.transaction((tx) => {
    // 音频绑定会把候选 id 记在 `audioAssetId`，先解绑定再删候选，避免留下悬空行。
    tx.delete(audioBindings)
      .where(
        and(
          eq(audioBindings.projectId, projectId),
          inArray(
            audioBindings.audioAssetId,
            existing.map((c) => c.id),
          ),
        ),
      )
      .run();

    // 解完绑定才删候选。
    tx.delete(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, projectId),
          inArray(
            videoCandidates.id,
            existing.map((c) => c.id),
          ),
        ),
      )
      .run();
  });

  return existing.length;
}

/**
 * 清掉一条轨上挂的音频引用，返回删除的引用行数；没有音频引用时返回 0。
 *
 * 匹配 `audio` 与 `audio_reference` 两种 `sourceKind`（前者是绑定到轨的音频，后者是原生音画
 * 生成时喂给模型的音频参考）。只删引用行，不动音频资产本身——资产可能被别的轨或分镜复用。
 * 接受主库或事务客户端，所以既能被 `deleteVideoTrackRows` 在事务里调用，也能单独维护。
 */
export function cleanupTrackAudioReferences(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
  trackId: string,
): number {
  const audioRefs = db
    .select({ id: videoTrackReferences.id, sourceId: videoTrackReferences.sourceId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, trackId),
        or(
          eq(videoTrackReferences.sourceKind, "audio"),
          eq(videoTrackReferences.sourceKind, "audio_reference"),
        ),
      ),
    )
    .all();

  if (audioRefs.length === 0) return 0;

  // 删引用行，音频资产保留。
  db.delete(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        inArray(
          videoTrackReferences.id,
          audioRefs.map((r) => r.id),
        ),
      ),
    )
    .run();

  return audioRefs.length;
}
