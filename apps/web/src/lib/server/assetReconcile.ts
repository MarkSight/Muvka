/**
 * 本地媒体丢失后的自愈：把路径已失效的资产重置回未生成，让用户可以重新生成。
 *
 * 数据通道：存储清理路由与维护适配器 → 本模块 → 重置资产行。
 * 边界：只处理本地文件缺失；远程引用（URL 等）不动——没法廉价校验，也不归本仓库管。
 * 不变量：
 *   1. 被 `dataObjects/ownershipPolicy.test.ts` 按源码文本扫描（扫 `lib/server` 全目录）：
 *      注释里不得写出表写入调用形态，要写就写「把该行重置」。
 *   2. 重置只清路径、生成状态与错误原因，不动提示词、选定候选等其他字段。
 *   3. 每次操作都带 `projectId` 过滤，不跨项目改行。
 */

import { type MarkArtLandDb, assets, derivedAssets } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { isMissingLocalFile } from "./storage";

/**
 * 扫描一个项目的资产与派生资产，把本地文件已不在的条目重置为未生成。
 *
 * 判据是 `isMissingLocalFile`：文件路径为空、是远程引用、或文件仍存在，都跳过——后者是正常运行态。
 * `assets` 看生成图与原始文件两个路径，`derivedAssets` 只看生成图；重置会清错误原因，
 * 避免用户看到上一次失败的陈旧信息。同步执行，项目内逐行处理。
 */
export function reconcileProjectAssets(db: MarkArtLandDb, projectId: string): void {
  for (const a of db.select().from(assets).where(eq(assets.projectId, projectId)).all()) {
    if (isMissingLocalFile(a.generatedImagePath)) {
      db.update(assets)
        .set({
          generatedImagePath: null,
          generationState: "idle",
          errorReason: null,
          updatedAt: now(),
        })
        .where(and(eq(assets.projectId, projectId), eq(assets.id, a.id)))
        .run();
    }
    if (isMissingLocalFile(a.filePath)) {
      db.update(assets)
        .set({ filePath: null, generationState: "idle", updatedAt: now() })
        .where(and(eq(assets.projectId, projectId), eq(assets.id, a.id)))
        .run();
    }
  }
  for (const d of db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    if (isMissingLocalFile(d.generatedImagePath)) {
      db.update(derivedAssets)
        .set({ generatedImagePath: null, generationState: "idle", errorReason: null })
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, d.id)))
        .run();
    }
  }
}

/**
 * 对每个项目都做一次自愈，用于批量清理存储之后。
 *
 * 项目集合从 `assets` 表推导：只有派生资产行、没有资产行的项目不会被扫到。
 */
export function reconcileAllAssets(db: MarkArtLandDb): void {
  const projectIds = new Set(
    db
      .select({ id: assets.projectId })
      .from(assets)
      .all()
      .map((r) => r.id),
  );
  for (const id of projectIds) reconcileProjectAssets(db, id);
}
