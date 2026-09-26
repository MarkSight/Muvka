/**
 * 单集修订快照的保留策略：命名快照不参与轮转，只裁剪 note 为空的自动快照。
 *
 * 数据通道：`snapshotEpisodeBeforeMutation` 在保存事务里调用本模块。
 * 边界：只删本集（按 objectKind + objectId 定位）的自动快照，不碰其他对象类别与命名快照。
 * {@link EPISODE_AUTOMATIC_SNAPSHOT_LIMIT} 是默认上限，revisions 路由把它报给前端。
 */
import { type MarkArtLandDb, versionSnapshots } from "@markartland/db";
import { and, asc, eq } from "drizzle-orm";
import { episodeRevisionObjectKind } from "./episodeRevisionSerializer";

/** 自动快照的保留条数：超出后从最旧的开始删。有备注的命名快照不参与轮转，可无限保留。 */
export const EPISODE_AUTOMATIC_SNAPSHOT_LIMIT = 50;

/**
 * 裁剪某集的自动快照，按 `createdAt` 升序（同刻用 id 兜底）从最旧开始删，返回删除条数。
 *
 * 只处理 `note` trim 后为空的自动快照；命名快照不占额度也不会被删。由
 * `snapshotEpisodeBeforeMutation` 在保存事务里调用，删错也随该事务回滚。
 *
 * @throws {RangeError} `keepAutomatic` 不是非负整数时——这是配置值，非法就直接失败。
 */
export function pruneEpisodeRevisionSnapshots(
  db: Pick<MarkArtLandDb, "select" | "delete">,
  projectId: string,
  episodeId: string,
  keepAutomatic = EPISODE_AUTOMATIC_SNAPSHOT_LIMIT,
): number {
  // 上限是调用方传的配置值，不是用户输入；非法形状直接抛错比静默跳过更容易被发现。
  if (!Number.isInteger(keepAutomatic) || keepAutomatic < 0) {
    throw new RangeError("keepAutomatic must be a non-negative integer");
  }
  const automatic = db
    .select({ id: versionSnapshots.id, note: versionSnapshots.note })
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .orderBy(asc(versionSnapshots.createdAt), asc(versionSnapshots.id))
    .all()
    // 「自动快照」= note 为空；只要不是空字符串（哪怕只有空格以外的备注）就不参与轮转。
    .filter((row) => row.note.trim().length === 0);
  const overflow = automatic.slice(0, automatic.length - keepAutomatic);
  for (const row of overflow)
    db.delete(versionSnapshots).where(eq(versionSnapshots.id, row.id)).run();
  return overflow.length;
}
