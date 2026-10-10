import { type DbTransaction, tasks } from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
/**
 * 骨架生成期间的来源锁（设计：docs/designs/2026-10-10-生成任务不停止与来源锁定.md D-004）。
 *
 * 骨架生成的输入 hash 含项目行、章节与章节事件（`skeletonGeneration.sourceIdentity`），生成期间
 * 任一者被修改都会触发 `skeleton_source_changed` / `skeleton_content_changed` 硬失败。用户裁决：
 * 点击骨架生成后锁死来源，直到任务结束（成功/失败/取消）才解锁。本模块只判锁不改数据；
 * 各写入命令与 worker 入口在写来源前调用，命中锁时把「不允许修改」拒绝在写入之前。
 * 锁的真值来自 `tasks` 表的活动（pending/running）骨架生成任务行，不额外建状态。
 */
import { and, eq, inArray } from "drizzle-orm";

/** 命中来源锁时返回的稳定错误码；调用方按它分支，不解析 message。 */
export const SKELETON_SOURCE_LOCKED = "skeleton_source_locked";

/**
 * 项目存在活动的骨架生成任务时返回 {@link SKELETON_SOURCE_LOCKED}，否则返回 null。
 * 兼容在事务句柄上调用（命令层可能在 `db.transaction` 内先查锁）。
 */
export function skeletonSourceLockError(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): typeof SKELETON_SOURCE_LOCKED | null {
  const active = db
    .select({ payload: tasks.payload })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.type, "creative_document_generation"),
        inArray(tasks.state, ["pending", "running"]),
      ),
    )
    .all();
  return active.some((row) => row.payload?.target === "skeleton") ? SKELETON_SOURCE_LOCKED : null;
}

/**
 * worker 入口用：锁激活时抛错，让任务以可读原因失败（任务中心写 `failure_reason`）。
 * 拦住「骨架生成开始前已入队」的章节写作 / 事件抽取任务，防止它们在生成期间改写来源。
 */
export function assertSkeletonSourceUnlocked(db: MarkArtLandDb, projectId: string): void {
  if (skeletonSourceLockError(db, projectId)) throw new Error(SKELETON_SOURCE_LOCKED);
}
