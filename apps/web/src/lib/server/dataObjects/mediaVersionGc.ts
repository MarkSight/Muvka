/**
 * 媒体版本的引用计数与延迟回收（GC）owner。
 *
 * 汇总一个 `mediaAssetVersions` 行上的全部引用——生成请求输入、未删除的请求输出、active membership
 * （可见性也算占用）、被拉片报告引用的参考片以及按 sha256 命中的 provider 上传缓存——只把零引用且超过保留期的版本交给删除方。
 * 硬边界：
 *   - 本模块从不自己删文件，一律走注入的 `discard` 回调；默认实现委托 `../storage` 的
 *     `discardStoredFile(dataRef)`（单参数：它在内部按 Data Root 解析 ref）。
 *   - 删除会话/线程不会在这里删字节：软删只结束 membership，只有「已移除且过期」的 membership
 *     才可能让版本变得可回收。
 *   - 只要还有活引用或 provider 缓存命中，版本就不动。
 * 默认删除器用惰性动态 import 装载：本模块与存储层无静态循环，测试可以注入假实现而不碰文件系统。
 * 存储侧的 import 链不包含 Next 专属模块，所以在 vitest 下也安全；API 路由仍可显式传入自己的删除器。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本模块删 `mediaAssetVersions` / `mediaAssetMemberships` 行并清空已删除输出的版本指针，
 * 注释里不得出现调用形态的表写入。
 */
import type { MuvkaDb } from "@muvka/db";
import { generationRequestOutputs, mediaAssetMemberships, mediaAssetVersions } from "@muvka/db";
import { and, eq, sql } from "drizzle-orm";

/** 默认保留期：7 天（单位 ms）；单次调用可用 `options.retentionMs` 覆盖。 */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Data Root 删除回调：必须把 `dataRef` 背后的字节删掉（或接受留下一个孤儿文件）。
 *
 * 只有它正常返回不抛错时，才轮到本模块删数据库行；抛错则该版本按失败登记、行全部保留。
 */
export type MediaVersionDiscarder = (
  db: MuvkaDb,
  dataRef: string,
  versionId: string,
) => Promise<void> | void;

/** GC 的可调参数；生产入口通常只传 `retentionMs`/`maxBatch`，测试注入 `now` 与 `discard`。 */
export interface MediaVersionGcOptions {
  /** 已移除 membership 与未使用上传的保留时长（ms），默认 {@link DEFAULT_RETENTION_MS}。 */
  retentionMs?: number;
  /** 评估用当前时刻，epoch ms；缺省取 `Date.now()`。 */
  now?: number;
  /** Data Root 删除回调；缺省走 storage 的 `discardStoredFile(dataRef)`。 */
  discard?: MediaVersionDiscarder;
  /** 单次调用最多处理多少个版本；缺省不限量。 */
  maxBatch?: number;
}

/** 一个可回收候选。 */
export interface MediaVersionGcCandidate {
  id: string;
  dataRef: string;
  sha256: string;
  byteLength: number;
  /** 该版本最近一次 membership 移除时刻（epoch ms）；从没有 membership 时为 null。 */
  removedAt: number | null;
}

/** 一轮 GC 的报告；`discarded` 与 `failed` 一起构成审计轨迹。 */
export interface MediaVersionGcReport {
  /** 检查过的 `mediaAssetVersions` 行数。 */
  scanned: number;
  /** 本轮实际处理的零引用且过保留期的版本。 */
  eligible: MediaVersionGcCandidate[];
  /** 字节已删除且数据库行已移除的版本。 */
  discarded: Array<{ id: string; dataRef: string }>;
  /** 删除回调抛错的版本；行保留，下一轮自然重试。 */
  failed: Array<{ id: string; dataRef: string; error: string }>;
}

/** 只读预览：不删任何东西，只报会回收哪些版本。 */
export interface MediaVersionGcPreview {
  scanned: number;
  eligible: MediaVersionGcCandidate[];
}

/** 默认删除器：惰性装载 storage 的 `discardStoredFile`，避免静态依赖与测试环境触碰文件系统。 */
async function defaultDiscard(_db: MuvkaDb, dataRef: string, _versionId: string): Promise<void> {
  const { discardStoredFile } = await import("../storage");
  discardStoredFile(dataRef);
}

/**
 * 只读扫描零引用候选并套用保留期规则：要么全部 membership 都已移除且最近一次移除早于保留窗口，
 * 要么从未有过 membership 且 `createdAt` 早于窗口。返回的候选尚未删除。
 */
function collectCandidates(
  db: MuvkaDb,
  retentionMs: number,
  now: number,
): MediaVersionGcCandidate[] {
  const cutoff = now - retentionMs;
  // 注意：`sql` 片段作为 SELECT 字段时 drizzle 不给列名加表前缀，会解析到子查询自己的别名上，
  // 所以下面直接用外层表的物理表名引用。
  const rows = db
    .select({
      id: mediaAssetVersions.id,
      dataRef: mediaAssetVersions.dataRef,
      sha256: mediaAssetVersions.sha256,
      byteLength: mediaAssetVersions.byteLength,
      createdAt: mediaAssetVersions.createdAt,
      hasMembership: sql<number>`exists (
        select 1 from media_asset_memberships m
        where m.media_version_id = media_asset_versions.id
      )`,
      lastRemovedAt: sql<number | null>`(
        select max(m.removed_at) from media_asset_memberships m
        where m.media_version_id = media_asset_versions.id
      )`,
    })
    .from(mediaAssetVersions)
    .where(
      sql`
        not exists (
          select 1 from generation_request_inputs i
          where i.media_version_id = media_asset_versions.id
        )
        and not exists (
          select 1 from generation_request_outputs o
          where o.media_version_id = media_asset_versions.id and o.state <> 'deleted'
        )
        and not exists (
          select 1 from media_asset_memberships a
          where a.media_version_id = media_asset_versions.id and a.state = 'active'
        )
        and not exists (
          select 1 from reference_breakdowns b
          where b.source_media_version_id = media_asset_versions.id
        )
        and not exists (
          select 1 from provider_file_references p
          where p.sha256 = media_asset_versions.sha256
        )
      `,
    )
    .orderBy(mediaAssetVersions.createdAt, mediaAssetVersions.id)
    .all();

  return rows
    .filter((row) =>
      row.hasMembership
        ? row.lastRemovedAt !== null && row.lastRemovedAt <= cutoff
        : row.createdAt <= cutoff,
    )
    .map((row) => ({
      id: row.id,
      dataRef: row.dataRef,
      sha256: row.sha256,
      byteLength: row.byteLength,
      removedAt: row.lastRemovedAt,
    }));
}

/** 版本总行数，只用于报告的 `scanned` 计数。 */
function countVersions(db: MuvkaDb): number {
  const row = db.select({ total: sql<number>`count(*)` }).from(mediaAssetVersions).get();
  return row?.total ?? 0;
}

/** 取保留时长与评估时刻；两者都可被调用方覆盖，缺省分别是 7 天与当前时间。 */
function resolveRetentionClock(options?: MediaVersionGcOptions): {
  retentionMs: number;
  now: number;
} {
  return {
    retentionMs: options?.retentionMs ?? DEFAULT_RETENTION_MS,
    now: options?.now ?? Date.now(),
  };
}

/** 按 `maxBatch` 截断候选；`undefined` 表示不限制，负数按 0 处理。 */
function limitBatch<T>(candidates: T[], maxBatch: number | undefined): T[] {
  return maxBatch === undefined ? candidates : candidates.slice(0, Math.max(0, maxBatch));
}

/**
 * 只读预览可回收版本；不删任何行、不碰字节。
 *
 * 供清理预览与测试断言使用；真正回收走 {@link collectGarbageMediaVersions}。
 */
export function previewGarbageMediaVersions(
  db: MuvkaDb,
  options?: MediaVersionGcOptions,
): MediaVersionGcPreview {
  const { retentionMs, now } = resolveRetentionClock(options);
  return {
    scanned: countVersions(db),
    eligible: limitBatch(collectCandidates(db, retentionMs, now), options?.maxBatch),
  };
}

/**
 * 回收零引用且过保留期的媒体版本：先交给删除器，成功后才在一个事务里清库。
 *
 * 删除前置检查（`collectCandidates` 已保证）：没有请求输入引用、没有非 `deleted` 的输出引用、
 * 没有 active membership、没有拉片报告引用、没有 provider 上传缓存命中，且已过保留期。
 * 删库顺序：先把状态为 `deleted` 的输出的 `mediaVersionId` 置空（`deleted` 输出按 D-025 不算引用，
 * 但它的 RESTRICT 外键会永久钉住版本行，所以清指针、保留审计行），再删该版本的 membership
 * （否则外键挡住版本行），最后删版本行。
 * 删除器抛错时把候选记进 `failed` 并原样保留所有行，下一轮自然重试。
 */
export async function collectGarbageMediaVersions(
  db: MuvkaDb,
  options?: MediaVersionGcOptions,
): Promise<MediaVersionGcReport> {
  const { retentionMs, now } = resolveRetentionClock(options);
  const scanned = countVersions(db);
  const eligible = limitBatch(collectCandidates(db, retentionMs, now), options?.maxBatch);
  const discard = options?.discard ?? defaultDiscard;
  const discarded: Array<{ id: string; dataRef: string }> = [];
  const failed: Array<{ id: string; dataRef: string; error: string }> = [];

  for (const candidate of eligible) {
    try {
      await discard(db, candidate.dataRef, candidate.id);
      db.transaction((tx) => {
        // `deleted` 状态输出按 D-025 不算引用，但它的 RESTRICT 外键会永久钉住版本行：
        // 清掉悬空指针、保留审计行。候选资格已保证没有其他状态的输出还指向这个版本。
        tx.update(generationRequestOutputs)
          .set({ mediaVersionId: null })
          .where(
            and(
              eq(generationRequestOutputs.mediaVersionId, candidate.id),
              eq(generationRequestOutputs.state, "deleted"),
            ),
          )
          .run();
        tx.delete(mediaAssetMemberships)
          .where(eq(mediaAssetMemberships.mediaVersionId, candidate.id))
          .run();
        tx.delete(mediaAssetVersions).where(eq(mediaAssetVersions.id, candidate.id)).run();
      });
      discarded.push({ id: candidate.id, dataRef: candidate.dataRef });
    } catch (error) {
      failed.push({
        id: candidate.id,
        dataRef: candidate.dataRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { scanned, eligible, discarded, failed };
}
