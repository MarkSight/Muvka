/**
 * 旧库媒体引用的两条一次性迁移：把远端 URL 拉回本地存储，把宿主绝对路径改写成 data-root 相对 ref。
 *
 * 两个入口都是维护期任务：`migrateStoredFileRefsToDataRoot` 挂在启动 warmup 上；
 * `migrateRemoteMediaToStorage` 当前没有生产调用方，只有单元测试与手工维护使用。
 * 逐行进行，单行失败不中断整批，最后按迁移/失败/隔离计数返回；除下载远端媒体外不新建文件。
 * 边界：只重写这些路径列，不改业务语义、不解码内容；不包事务——已成功的行保留，重复运行补齐。
 *
 * Legacy: 兼容 2026-07 之前生成的媒体行——旧版本把 ComfyUI 远端 URL 和主机绝对路径直接入库；
 * 仍可能有未升级的旧库需要这两段迁移。等旧库升级窗口关闭（不再支持从该版本直升）后删除；
 * 清偿条件待登记到 docs/designs/_map.md 债务台账。
 * 回归：`storageMigration.test.ts`（已用真实旧表形状的历史行验证：远端 URL 下载回写、绝对路径改写、
 * Data Root 外路径隔离）。
 */
import { isAbsolute } from "node:path";
import {
  type MarkArtLandDb,
  agentSessions,
  assets,
  derivedAssets,
  imageFlows,
  normalizeStoredRef,
  skillRegistry,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { type StorageCategory, storeRemoteAsset } from "./storage";

/**
 * 一次迁移的计数结果。
 * `quarantined` 只有 ref 迁移会给出：越界路径被清空（或从数组里删掉）的条数。
 */
interface MigrationResult {
  /** 成功改写的行数。 */
  migrated: number;
  /** 逐行失败数；这些行保留原值，重复运行会再试。 */
  failed: number;
  /** 越界路径被隔离（清空）的条数；仅 ref 迁移返回。 */
  quarantined?: number;
}

/** 迁移涉及的业务表联合类型；每张表都有 `projectId` 与主键 `id`。 */
type Table =
  | typeof assets
  | typeof derivedAssets
  | typeof storyboards
  | typeof imageFlows
  | typeof videoTracks
  | typeof videoCandidates;

/** 一条「远端媒体」列：按行取值判断是否要下载回本地并改写。 */
interface RemoteMediaField {
  /** 目标表。 */
  table: Table;
  /** 主键列，写回时用于定位行。 */
  id: AnySQLiteColumn;
  /** 行对象的属性名，同时也是数据库列名。 */
  key: string;
  /** 同名列的 drizzle 句柄；当前迁移流程未使用该字段。 */
  column: AnySQLiteColumn;
  /** 落盘分类；函数形式用于一行里按资产类型分流的列（见 `FIELDS`）。 */
  category: StorageCategory | ((row: Record<string, unknown>) => StorageCategory);
}

/** 判定远端引用：只认 http(s) 与 data；`blob:` 是浏览器本地对象，服务端拉不到，不在此列。 */
const REMOTE_RE = /^https?:|^data:/i;

/** 单个远端文件的下载超时，单位 ms；超时按 `failed` 计数并保留原 URL，不重试。 */
const DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * 需要回填的远端媒体列清单：同一张表可能有多列，`assets.filePath` 按资产类型分流到三个分类。
 * 与下面的 `STORED_REF_FIELDS` 是两份用途不同的清单，增删列时两处都要看。
 */
const FIELDS: RemoteMediaField[] = [
  {
    table: assets,
    id: assets.id,
    key: "generatedImagePath",
    column: assets.generatedImagePath,
    category: "images",
  },
  {
    table: assets,
    id: assets.id,
    key: "referenceImagePath",
    column: assets.referenceImagePath,
    category: "images",
  },
  {
    table: assets,
    id: assets.id,
    key: "filePath",
    column: assets.filePath,
    category: (row) => (row.type === "audio" ? "audio" : row.type === "clip" ? "videos" : "images"),
  },
  {
    table: derivedAssets,
    id: derivedAssets.id,
    key: "generatedImagePath",
    column: derivedAssets.generatedImagePath,
    category: "images",
  },
  {
    table: derivedAssets,
    id: derivedAssets.id,
    key: "referenceImagePath",
    column: derivedAssets.referenceImagePath,
    category: "images",
  },
  {
    table: storyboards,
    id: storyboards.id,
    key: "imagePath",
    column: storyboards.imagePath,
    category: "images",
  },
  {
    table: storyboards,
    id: storyboards.id,
    key: "audioPath",
    column: storyboards.audioPath,
    category: "audio",
  },
  {
    table: imageFlows,
    id: imageFlows.id,
    key: "resultImagePath",
    column: imageFlows.resultImagePath,
    category: "images",
  },
  {
    table: videoTracks,
    id: videoTracks.id,
    key: "storyboardImagePath",
    column: videoTracks.storyboardImagePath,
    category: "images",
  },
  {
    table: videoTracks,
    id: videoTracks.id,
    key: "lastFrameImagePath",
    column: videoTracks.lastFrameImagePath,
    category: "images",
  },
  {
    table: videoCandidates,
    id: videoCandidates.id,
    key: "filePath",
    column: videoCandidates.filePath,
    category: "videos",
  },
];

/** 需要归一化的「存储引用」列：只按主键定位，不关心分类。 */
interface StoredRefField {
  table: Table;
  id: AnySQLiteColumn;
  key: string;
}

/** 与 `FIELDS` 对应的 11 个路径列（含 assets 与 derivedAssets 各有三列）。 */
const STORED_REF_FIELDS: StoredRefField[] = [
  { table: assets, id: assets.id, key: "generatedImagePath" },
  { table: assets, id: assets.id, key: "referenceImagePath" },
  { table: assets, id: assets.id, key: "filePath" },
  { table: derivedAssets, id: derivedAssets.id, key: "generatedImagePath" },
  { table: derivedAssets, id: derivedAssets.id, key: "referenceImagePath" },
  { table: storyboards, id: storyboards.id, key: "imagePath" },
  { table: storyboards, id: storyboards.id, key: "audioPath" },
  { table: imageFlows, id: imageFlows.id, key: "resultImagePath" },
  { table: videoTracks, id: videoTracks.id, key: "storyboardImagePath" },
  { table: videoTracks, id: videoTracks.id, key: "lastFrameImagePath" },
  { table: videoCandidates, id: videoCandidates.id, key: "filePath" },
];

/** 值是不是一个可以下载的远端引用（非字符串一律 false）。 */
function isRemoteMedia(value: unknown): value is string {
  return typeof value === "string" && REMOTE_RE.test(value);
}

/**
 * 一次性维护：把本地存储强制之前生成的远端媒体拉回本地，并改写持久化的引用。
 *
 * 逐字段全表扫描，只处理仍是远端引用的行；每行用自己的 30 秒超时下载，下载或写库失败只让该行
 * 计入 `failed`，原 URL 保留，其余行继续。已在本地的行不会被再次下载，所以可以重复运行。
 * 下载走 {@link storeRemoteAsset}，因此同样受出站策略与媒体大小上限约束。
 *
 * Legacy: 只为升级旧库时补本地副本保留；等旧库升级窗口关闭后随本模块一起删除。
 */
export async function migrateRemoteMediaToStorage(db: MarkArtLandDb): Promise<MigrationResult> {
  let migrated = 0;
  let failed = 0;

  for (const field of FIELDS) {
    const rows = db.select().from(field.table).all() as Record<string, unknown>[];
    const idName = field.id.name;

    for (const row of rows) {
      const value = row[field.key];
      if (!isRemoteMedia(value)) continue;
      const category = typeof field.category === "function" ? field.category(row) : field.category;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      try {
        const localPath = await storeRemoteAsset(db, value, category, controller.signal);
        db.update(field.table)
          .set({ [field.key]: localPath })
          .where(eq(field.id, row[idName] as string))
          .run();
        migrated += 1;
      } catch {
        failed += 1;
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  return { migrated, failed };
}

/** 数据库读出的任意值归一化为字符串 ref；非字符串（null、数字、对象）返回 null。 */
function normalizeStringRef(value: unknown): string | null {
  return typeof value === "string" ? normalizeStoredRef(value) : null;
}

/**
 * `skill_registry.path` 是技能目录的宿主路径且不允许 null。
 *
 * 越界的旧路径按空串隔离（该技能会加载失败，但不会指向 Data Root 外的目录）；
 * `null` 表示这一行没有路径可写，调用方跳过。
 */
function normalizePersistedSkillPath(value: unknown): string | null {
  const normalized = normalizeStringRefForMigration(value);
  if (normalized.quarantined) return "";
  if (normalized.value === null) return null;
  return isAbsolute(normalized.value) ? "" : normalized.value;
}

/**
 * 把旧版写入的宿主绝对路径（含 Windows 形状、旧 `.markartland` 前缀）改成 data-root 相对 ref。
 *
 * 覆盖范围：`STORED_REF_FIELDS` 的 11 个标量列，加上 `image_flows.reference_image_paths`
 * （数组元素）、`agent_sessions.chunks[].path`（归档块）与 `skill_registry.path`。
 * 越界路径按列的形状隔离：标量列清空、数组元素直接去掉、chunks 里的整条丢掉、技能路径置空串。
 * 单行异常计入 `failed` 并继续；已在 Data Root 内的相对 ref 不产生写入，因此重复运行开销很小。
 * 逐表 `.all()` 全量读入内存，按维护期一次性任务设计。
 */
export function migrateStoredFileRefsToDataRoot(db: MarkArtLandDb): MigrationResult {
  let migrated = 0;
  let failed = 0;
  let quarantined = 0;

  for (const field of STORED_REF_FIELDS) {
    const rows = db.select().from(field.table).all() as Record<string, unknown>[];
    const idName = field.id.name;
    for (const row of rows) {
      const value = row[field.key];
      try {
        const normalized = normalizeStringRefForMigration(value);
        if (!normalized.changed) continue;
        db.update(field.table)
          .set({ [field.key]: normalized.value })
          .where(eq(field.id, row[idName] as string))
          .run();
        migrated += 1;
        if (normalized.quarantined) quarantined += 1;
      } catch {
        failed += 1;
      }
    }
  }

  // 越界路径与空串直接从数组里消失（其余元素顺序不变）；`migrated` 记的是值发生变化的元素个数。
  for (const row of db.select().from(imageFlows).all()) {
    const normalized = row.referenceImagePaths.map((value) =>
      normalizeStringRefForMigration(value),
    );
    const next = normalized.flatMap((result) => (result.value ? [result.value] : []));
    if (JSON.stringify(next) === JSON.stringify(row.referenceImagePaths)) continue;
    try {
      db.update(imageFlows)
        .set({ referenceImagePaths: next })
        .where(eq(imageFlows.id, row.id))
        .run();
      migrated += next.filter((value, index) => value !== row.referenceImagePaths[index]).length;
      quarantined += normalized.filter((result) => result.quarantined).length;
    } catch {
      failed += 1;
    }
  }

  // 被隔离的归档块整条丢弃：路径已经不可信，留着会让会话读取指向 Data Root 之外。
  for (const row of db.select().from(agentSessions).all()) {
    let changed = 0;
    const chunks = row.chunks.flatMap((chunk) => {
      const normalized = normalizeStringRefForMigration(chunk.path);
      if (normalized.changed) changed += 1;
      if (normalized.quarantined) {
        quarantined += 1;
        return [];
      }
      return [{ ...chunk, path: normalized.value ?? chunk.path }];
    });
    if (changed === 0) continue;
    try {
      db.update(agentSessions).set({ chunks }).where(eq(agentSessions.id, row.id)).run();
      migrated += changed;
    } catch {
      failed += 1;
    }
  }

  for (const row of db.select().from(skillRegistry).all()) {
    const next = normalizePersistedSkillPath(row.path);
    if (next === null || next === row.path) continue;
    try {
      db.update(skillRegistry).set({ path: next }).where(eq(skillRegistry.id, row.id)).run();
      migrated += 1;
    } catch {
      failed += 1;
    }
  }

  return { migrated, failed, quarantined };
}

/**
 * 归一化一行里的单个路径值，并告诉调用方它是否被改动、是否属于越界隔离。
 *
 * `normalizeStoredRef` 只有在「Data Root 之外且没有旧前缀可剥」时才抛错，这里把这种情况记成
 * 隔离（`value: null`、`changed: true`、`quarantined: true`），让上层按列的形状清理而不是中断迁移。
 * 非字符串返回三字段全空，表示这行本来就没有可迁移的值。
 */
function normalizeStringRefForMigration(value: unknown): {
  value: string | null;
  changed: boolean;
  quarantined: boolean;
} {
  if (typeof value !== "string") return { value: null, changed: false, quarantined: false };
  try {
    const normalized = normalizeStoredRef(value);
    return { value: normalized, changed: normalized !== value, quarantined: false };
  } catch {
    return { value: null, changed: true, quarantined: true };
  }
}
