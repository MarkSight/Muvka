/**
 * 项目生产媒体导入首页素材库（首页素材库 · 项目页签，2026-09-24）。
 *
 * 背景：项目页签原本只列「在本项目生成过或归档进来」的媒体，项目真正的生产图片（角色、场景、
 * 道具设定图与派生变体）反而看不到，没用过首页的项目打开是空的。本模块把这些图片变成可引用素材：
 * 每张当前图片对应一个 owner 媒体版本（按内容哈希去重、不复制字节——版本指向同一个 Data Root
 * 引用），并在项目 scope 下挂一条 active membership，`sourceKind` 为 `project_asset`、
 * `sourceId` 为资产行 id。
 * 幂等且增量：按 dataRef 跳过没变的图片；重新生成的图片落成新版本，同一资产旧的 membership 退役，
 * 所以页签始终反映生产现状。
 * 边界：只读资产表，写入都经 `mediaVersionCommands` 的 owner 命令；不做鉴权，调用方保证
 * `scopeId` 与 `ownerUserId` 已按当前用户校验过。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 注释里不得出现调用形态的表写入。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  materializeForProvider,
  mediaAssetMemberships,
  mediaAssetVersions,
  normalizeStoredRef,
  storyboards,
} from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import {
  ensureScopeMembership,
  materializeMediaVersion,
  removeScopeMembership,
} from "./mediaVersionCommands";

/** 导入来源标记，写进 `mediaAssetMemberships.sourceKind`；导入与换版筛选都按它识别。 */
export const PROJECT_ASSET_SOURCE_KIND = "project_asset";

/** 认的图片后缀 → MIME；表外的后缀（含 GIF、视频）一律跳过，不导入素材库。 */
const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** 只按后缀判 MIME；不认的后缀返回 null，由调用方跳过（不读文件头、不猜类型）。 */
function imageMediaType(ref: string): string | null {
  const lower = ref.toLowerCase();
  const extension = Object.keys(IMAGE_EXTENSIONS).find((ext) => lower.endsWith(ext));
  return extension ? (IMAGE_EXTENSIONS[extension] ?? null) : null;
}

/** 待导入的一张图片：资产/派生资产行 id 与它当前的图片引用。 */
interface ProductionImage {
  /** 行主键（`assets` 为 `ast_*`，`derivedAssets` 为 `dva_*`），落成 membership 的 `sourceId`。 */
  sourceId: string;
  /** 库里的图片路径值，尚未归一化。 */
  ref: string;
}

/**
 * 收集项目下所有当前图片：基础资产与派生资产各查一遍。
 *
 * 每行取 `generatedImagePath`，没有才退回 `referenceImagePath`；两列都为空的行跳过。
 */
function productionImages(db: MarkArtLandDb, projectId: string): ProductionImage[] {
  const images: ProductionImage[] = [];
  for (const row of db
    .select({
      id: assets.id,
      generated: assets.generatedImagePath,
      reference: assets.referenceImagePath,
    })
    .from(assets)
    .where(eq(assets.projectId, projectId))
    .all()) {
    const ref = row.generated ?? row.reference;
    if (ref) images.push({ sourceId: row.id, ref });
  }
  for (const row of db
    .select({
      id: derivedAssets.id,
      generated: derivedAssets.generatedImagePath,
      reference: derivedAssets.referenceImagePath,
    })
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    const ref = row.generated ?? row.reference;
    if (ref) images.push({ sourceId: row.id, ref });
  }
  return images;
}

/**
 * 把项目的生产图片同步进指定 scope 的素材库，返回本次新导入的图片数。
 *
 * 增量判定：按 `sourceKind` + `sourceId` 取该 scope 下已有的 active membership；其中已有同一
 * `dataRef` 的版本就跳过（重复打开页签只会走到这一步）。否则登记媒体版本、挂 membership，并把该
 * 资产在这个 scope 下旧的 membership 逐一退役——是换版，不是叠加。
 * 降级：路径归一化失败、后缀不是认的图片类型、文件在 Data Root 下不存在，都只跳过这一张，不抛错、
 * 不影响其他图片；`imported` 只统计真正新增的。
 * 前置条件：`scopeId` 属于 `ownerUserId`，由调用方校验，本函数不再查权限。
 * 性能：每张新图片读一次文件算 sha256；没变的图片只付一次查询。
 */
export function syncProjectProductionMedia(
  db: MarkArtLandDb,
  input: { projectId: string; scopeId: string; ownerUserId: string },
): { imported: number } {
  const images = productionImages(db, input.projectId);
  if (images.length === 0) return { imported: 0 };
  // 一次查回该 scope 下这批资产的导入行，循环里不再按资产查库。
  const current = new Map<
    string,
    { membershipId: string; mediaVersionId: string; dataRef: string }[]
  >();
  for (const row of db
    .select({
      membershipId: mediaAssetMemberships.id,
      mediaVersionId: mediaAssetMemberships.mediaVersionId,
      sourceId: mediaAssetMemberships.sourceId,
      dataRef: mediaAssetVersions.dataRef,
    })
    .from(mediaAssetMemberships)
    .innerJoin(mediaAssetVersions, eq(mediaAssetVersions.id, mediaAssetMemberships.mediaVersionId))
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.sourceKind, PROJECT_ASSET_SOURCE_KIND),
        eq(mediaAssetMemberships.state, "active"),
        inArray(
          mediaAssetMemberships.sourceId,
          images.map((image) => image.sourceId),
        ),
      ),
    )
    .all()) {
    const list = current.get(row.sourceId) ?? [];
    list.push({
      membershipId: row.membershipId,
      mediaVersionId: row.mediaVersionId,
      dataRef: row.dataRef,
    });
    current.set(row.sourceId, list);
  }

  let imported = 0;
  for (const image of images) {
    let dataRef: string | null;
    try {
      dataRef = normalizeStoredRef(image.ref);
    } catch {
      // 越界或无法归一的旧路径按坏数据跳过，不让一张图拖垮整次导入。
      continue;
    }
    const mediaType = dataRef ? imageMediaType(dataRef) : null;
    if (!dataRef || !mediaType) continue;
    const existing = current.get(image.sourceId) ?? [];
    // 内容没变：同一资产在同一 scope 下已有这个 dataRef，什么都不用做。
    if (existing.some((entry) => entry.dataRef === dataRef)) continue;
    let bytes: Buffer;
    try {
      const path = materializeForProvider(dataRef);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      bytes = readFileSync(path);
    } catch {
      // 文件在 Data Root 下已不存在（清理过或换了机器）：跳过，不登记指向空文件的版本。
      continue;
    }
    const version = materializeMediaVersion(db, {
      ownerUserId: input.ownerUserId,
      dataRef,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      mediaKind: "image",
      mediaType,
    });
    const membership = ensureScopeMembership(db, {
      scopeId: input.scopeId,
      mediaVersionId: version.id,
      sourceKind: PROJECT_ASSET_SOURCE_KIND,
      sourceId: image.sourceId,
    });
    if (!membership.ok) continue;
    // 旧版本退役走后者的 owner 命令：只置 membership 为 removed，不删版本与字节。
    for (const entry of existing) {
      if (entry.membershipId === membership.membershipId) continue;
      removeScopeMembership(db, { scopeId: input.scopeId, mediaVersionId: entry.mediaVersionId });
    }
    imported += 1;
  }
  return { imported };
}

/**
 * 给项目分镜的当前图片登记媒体版本（只登记版本，不挂素材库 membership）。
 *
 * 连贯性准入把分镜图当关键帧（首帧）用时要读它的内容哈希，哈希只能来自媒体版本；资产图有首页素材库同步
 * 兜底，分镜图没有，导致图生视频永远拿不到关键帧。幂等：同内容复用已有版本；路径越界 / 后缀不认 /
 * 文件不存在只跳过这一张。返回本次新登记（含复用命中）的分镜图数。
 */
export function registerStoryboardImageVersions(
  db: MarkArtLandDb,
  input: { projectId: string; ownerUserId: string },
): { registered: number } {
  let registered = 0;
  for (const row of db
    .select({ id: storyboards.id, imagePath: storyboards.imagePath })
    .from(storyboards)
    .where(eq(storyboards.projectId, input.projectId))
    .all()) {
    if (!row.imagePath) continue;
    let dataRef: string | null;
    try {
      dataRef = normalizeStoredRef(row.imagePath);
    } catch {
      continue;
    }
    const mediaType = dataRef ? imageMediaType(dataRef) : null;
    if (!dataRef || !mediaType) continue;
    let bytes: Buffer;
    try {
      const path = materializeForProvider(dataRef);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    materializeMediaVersion(db, {
      ownerUserId: input.ownerUserId,
      dataRef,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      mediaKind: "image",
      mediaType,
    });
    registered += 1;
  }
  return { registered };
}
