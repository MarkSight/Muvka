/**
 * 单集修订的保存点：作者态修改之前先把当前聚合打成快照，并推进修订号（CAS）。
 *
 * 数据通道：保存点命令、批量编辑命令与恢复流程 → 本模块 → `episodeRevisionHeads`（版本号）
 * 与 `versionSnapshots`（载荷）；成功后发一条 `episode_revision` 项目变更事件。
 *
 * 不变量：
 *   1. 版本检查、头推进、写快照、裁剪旧快照都在调用方事务里，写失败一起回滚；
 *   2. 头推进是条件更新（按旧版本号比对），`changes !== 1` 说明有并发写入，返回
 *      `version_conflict` 并附「最近快照 → 当前状态」的 diff 提示；
 *   3. 快照内容是「修改前的状态 + 当前版本号」：返回的 `snapshotVersion` 是被保存的那一版，
 *      `version` 是推进后的新版本。
 *
 * 边界：只管集级聚合，不鉴权；`projectId` 必须已由上层授权。
 */
import { type MarkArtLandDb, episodeRevisionHeads, versionSnapshots } from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { domainFailure, domainSuccess } from "./dataObjects/contracts";
import { diffEpisodeRevisions } from "./episodeRevisionDiff";
import { pruneEpisodeRevisionSnapshots } from "./episodeRevisionRetention";
import {
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
  serializeEpisodeRevision,
} from "./episodeRevisionSerializer";

/** 打快照的原因；`restore` 只由恢复流程内部使用，外部命令不允许传。 */
export type EpisodeRevisionSnapshotReason = "save_point" | "bulk_edit" | "restore";

/** 本模块需要的连接能力：读、写、删，都在调用方事务里执行。 */
export type EpisodeRevisionTransactionDb = Pick<
  MarkArtLandDb,
  "select" | "insert" | "update" | "delete"
>;

/** 读当前修订头；还没有头（从未保存过）返回 undefined，调用方按版本 0 处理。 */
function currentHead(db: Pick<MarkArtLandDb, "select">, projectId: string, episodeId: string) {
  return db
    .select()
    .from(episodeRevisionHeads)
    .where(
      and(
        eq(episodeRevisionHeads.projectId, projectId),
        eq(episodeRevisionHeads.episodeId, episodeId),
      ),
    )
    .get();
}

/**
 * 构造 `version_conflict`：`retryable: true`，details 带服务端当前版本号，以及
 * 「最近一版快照 → 当前状态」的 diff（快照或当前状态读不出来时 `diffHint` 为 null）。
 */
function conflict(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
  currentVersion: number,
) {
  const latest = db
    .select({ snapshot: versionSnapshots.snapshot })
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .orderBy(desc(versionSnapshots.version))
    .get();
  const saved = latest ? parseEpisodeRevisionSnapshot(latest.snapshot) : null;
  const current = serializeEpisodeRevision(db, projectId, episodeId);
  return domainFailure("version_conflict", "Episode changed after it was loaded", {
    retryable: true,
    details: {
      currentVersion,
      diffHint: saved && current ? diffEpisodeRevisions(saved, current) : null,
    },
  });
}

/**
 * 只读的 CAS 检查，供无副作用的批量命令预检：`expectedVersion` 缺省时不做比较，返回
 * `server_authoritative`。
 *
 * 非整数或负数的 `expectedVersion` 返回 `invalid_input`；版本不一致返回
 * `version_conflict`（含 diff 提示）。不写任何行。
 */
export function checkEpisodeRevisionVersion(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
  expectedVersion?: number,
) {
  if (
    expectedVersion !== undefined &&
    (!Number.isInteger(expectedVersion) || expectedVersion < 0)
  ) {
    return domainFailure("invalid_input", "expectedVersion must be a non-negative integer");
  }
  const version = currentHead(db, projectId, episodeId)?.version ?? 0;
  if (expectedVersion !== undefined && version !== expectedVersion) {
    return conflict(db, projectId, episodeId, version);
  }
  return domainSuccess(
    {
      consistency: expectedVersion === undefined ? "server_authoritative" : "expected_version",
    },
    [],
    { version },
  );
}

/**
 * 在调用方事务里、作者态修改之前保存当前聚合并推进修订头。
 *
 * 快照与头要么一起成功、要么随调用方事务回滚（调用方抛错会连快照一起撤销）。头推进用
 * 条件更新，`changes !== 1` 说明并发写入抢先，返回 `version_conflict`；首次保存靠
 * (projectId, episodeId) 唯一索引挡住并发插入。
 *
 * `note` 上限 200 字；note 为空的快照算自动快照，受 `pruneEpisodeRevisionSnapshots` 轮转。
 * 返回的 `snapshotVersion` 是被保存的旧版本，`version` 是推进后的新版本。
 */
export function snapshotEpisodeBeforeMutation(
  db: EpisodeRevisionTransactionDb,
  projectId: string,
  episodeId: string,
  input: {
    reason: EpisodeRevisionSnapshotReason;
    expectedVersion?: number;
    note?: string;
  },
) {
  // note 只允许字符串且不超过 200 字；其他形状按 invalid_input 拒绝。
  if (input.note !== undefined && typeof input.note !== "string")
    return domainFailure("invalid_input", "note must be a string");
  if (input.note !== undefined && input.note.length > 200)
    return domainFailure("invalid_input", "note must not exceed 200 characters");

  // 命令 owner 共用根连接的查询表面；事务类型缺的 `$client` 本模块不用。
  const transactionalDb = db as MarkArtLandDb;
  const snapshot = serializeEpisodeRevision(transactionalDb, projectId, episodeId);
  // 快照取不到等于剧集不存在或不属于本项目：返回 not_found，不推进版本。
  if (!snapshot) return domainFailure("not_found", "Episode not found");

  const checked = checkEpisodeRevisionVersion(
    transactionalDb,
    projectId,
    episodeId,
    input.expectedVersion,
  );
  if (!checked.ok) return checked;
  const head = currentHead(transactionalDb, projectId, episodeId);
  const currentVersion = checked.version ?? 0;
  const nextVersion = currentVersion + 1;
  // 有头走条件更新；没有头则插入，靠唯一索引挡住并发首建。两种路径都要求去重后只影响 1 行。
  if (head) {
    const updated = db
      .update(episodeRevisionHeads)
      .set({ version: nextVersion, updatedAt: now() })
      .where(
        and(eq(episodeRevisionHeads.id, head.id), eq(episodeRevisionHeads.version, currentVersion)),
      )
      .run();
    // changes 为 0：这一版已被并发写入推进，按冲突返回而不是覆盖。
    if (updated.changes !== 1)
      return conflict(transactionalDb, projectId, episodeId, currentVersion);
  } else {
    const inserted = db
      .insert(episodeRevisionHeads)
      .values({
        id: newId("erh"),
        projectId,
        episodeId,
        version: nextVersion,
        updatedAt: now(),
      })
      .onConflictDoNothing()
      .run();
    // 唯一索引冲突同样按版本冲突处理，并回读最新版本号再返回。
    if (inserted.changes !== 1)
      return conflict(
        transactionalDb,
        projectId,
        episodeId,
        currentHead(transactionalDb, projectId, episodeId)?.version ?? currentVersion,
      );
  }

  // 快照记「修改前」的状态，所以版本号用 currentVersion 而不是 nextVersion。
  db.insert(versionSnapshots)
    .values({
      id: newId("ver"),
      projectId,
      objectKind: episodeRevisionObjectKind(episodeId),
      objectId: episodeId,
      version: currentVersion,
      snapshot: JSON.stringify(snapshot),
      note: input.note ?? "",
      createdAt: now(),
    })
    .run();
  // 裁剪与保存同事务：保存失败时删除一起回滚，不会误删仍在用的旧快照。
  pruneEpisodeRevisionSnapshots(transactionalDb, projectId, episodeId);
  return domainSuccess(
    {
      snapshotVersion: currentVersion,
      reason: input.reason,
      consistency:
        input.expectedVersion === undefined ? "server_authoritative" : "expected_version",
    },
    [projectChange("episode_revision", { projectId, scriptEpisodeId: episodeId })],
    { version: nextVersion },
  );
}
