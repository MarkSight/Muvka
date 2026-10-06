/**
 * 视频提交前按分镜当前状态重算轨道参考。
 *
 * 数据通道：`tracks/generate` 准入前 → 本模块读分镜当前选中图（`storyboards.imagePath`）与
 * 挂接资产（`storyboard_assets`）→ 经 `replaceTrackReferences` 写回。
 * 动机：轨道的 first_frame 与资产参考只在生成轨道提示词时写入，之后采用 / 批准分镜图或改分镜挂接，
 * 轨道仍是旧参考，准入一律 `reference_capacity_insufficient`。
 * 幂等：参考内容与轨道现状一致时 `replaceTrackReferences` 返回 `reused`，不写库。
 * 参考组装只有这一份：`workers.ts:buildTrackVideoPrompt` 也调用 `computeTrackReferences`
 *（音频绑定保留，其后是分镜图，再是资产），不得在 worker 里另写一份。
 */
import {
  type MarkArtLandDb,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { VideoDescSchema, newId } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { replaceTrackReferences } from "./dataObjects/trackCommands";

export interface TrackReferenceDraft {
  sourceKind: string;
  sourceId: string;
  role: string;
}

/** `replaceTrackReferences` 能校验通过的来源类别；其余（如连续性末帧 artifact）不由本模块改写。 */
const REWRITABLE_KINDS = new Set(["asset", "derived_asset", "storyboard_image", "audio"]);

/**
 * 纯计算：按轨内有序分镜算出应有的参考列表。轨道没有分镜或分镜缺失时返回 null（不动现状）。
 * 现有引用里有本模块不认识的来源类别时也返回 null，避免整体替换把它们丢掉；
 * `dropForeignKinds` 给提示词生成 worker 用——它本来就整体重建视觉引用，这些类别照旧被丢弃。
 */
export function computeTrackReferences(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
  options: { dropForeignKinds?: boolean } = {},
): TrackReferenceDraft[] | null {
  const track = db
    .select({ id: videoTracks.id, storyboardId: videoTracks.storyboardId })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) return null;

  const memberIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, trackId))
    .orderBy(asc(videoTrackStoryboards.order))
    .all()
    .map((member) => member.storyboardId);
  if (memberIds.length === 0 && track.storyboardId) memberIds.push(track.storyboardId);
  if (memberIds.length === 0) return null;

  const existing = db
    .select({
      sourceKind: videoTrackReferences.sourceKind,
      sourceId: videoTrackReferences.sourceId,
      role: videoTrackReferences.role,
    })
    .from(videoTrackReferences)
    .where(eq(videoTrackReferences.videoTrackId, trackId))
    .orderBy(asc(videoTrackReferences.order))
    .all();
  if (!options.dropForeignKinds && existing.some((ref) => !REWRITABLE_KINDS.has(ref.sourceKind))) {
    return null;
  }

  const rowsById = new Map(
    db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, memberIds)))
      .all()
      .map((row) => [row.id, row] as const),
  );
  const rows = memberIds.map((id) => rowsById.get(id));
  if (rows.some((row) => !row)) return null;

  const refs: TrackReferenceDraft[] = existing
    .filter((ref) => ref.sourceKind === "audio")
    .map((ref) => ({ sourceKind: ref.sourceKind, sourceId: ref.sourceId, role: ref.role }));

  const present = rows.flatMap((row) => (row ? [row] : []));
  for (const [index, row] of present.entries()) {
    if (!row.imagePath) continue;
    const role =
      index === 0 ? "first_frame" : index === present.length - 1 ? "last_frame" : "reference_image";
    refs.push({ sourceKind: "storyboard_image", sourceId: row.id, role });
  }

  const seen = new Set<string>();
  for (const row of present) {
    const linked = db
      .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
      .from(storyboardAssets)
      .where(eq(storyboardAssets.storyboardId, row.id))
      .orderBy(asc(storyboardAssets.order))
      .all();
    const parsed = VideoDescSchema.safeParse(row.videoDesc);
    const entries =
      linked.length > 0
        ? linked
        : (parsed.success ? parsed.data.assetIds : []).map((assetId) => ({
            assetId,
            assetKind: "asset",
          }));
    for (const entry of entries) {
      const sourceKind = entry.assetKind === "derived_asset" ? "derived_asset" : "asset";
      const key = `${sourceKind}:${entry.assetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ sourceKind, sourceId: entry.assetId, role: "reference_image" });
    }
  }
  return refs;
}

/**
 * 对一条轨重算参考并写回。返回是否真的改了库；计算不出（null）、写回失败（如挂接的资产已被删）
 * 都视为没改，由随后的连续性准入给出权威结论。
 */
export function syncTrackReferences(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
): { changed: boolean } {
  const refs = computeTrackReferences(db, projectId, trackId);
  if (!refs) return { changed: false };
  const result = replaceTrackReferences(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    trackId,
    refs,
  );
  if (!result.ok) return { changed: false };
  return { changed: !result.reused };
}
