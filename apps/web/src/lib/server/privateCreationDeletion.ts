/**
 * 首页私有创作的删除流程：线程软删除、purge（清成员关系与输出标记）与单个候选输出删除。
 *
 * 数据通道：`/api/creation/*` 与 `/api/generations/outputs/[outputId]` → 本模块 →
 * `creation_*`/`generation_*`/`media_asset_*` 表；字节回收不在这里。
 * 不变量：
 *   1. 删除线程只是隐藏，不销毁共享字节；版本行变成 GC 候选，由延迟 GC 在保留期后交给 Data Root（T010）；
 *      归档到项目的版本保留项目成员关系，永远不算独占。
 *   2. purge 需要预览时签发的 token，线程里还有活动请求时拒绝。
 *   3. 归属经线程的 scope 判定（`getCreationThreadForUser`），不按输出行直接判。
 * 单位：字节（`exclusiveByteLength`）。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-015 可见生命周期）
 */

import { createHash } from "node:crypto";
import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";

import { now } from "@markartland/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  getCreationThreadForUser,
  softDeleteCreationThread,
} from "./dataObjects/creationThreadCommands.js";
import { appendGenerationEvent } from "./dataObjects/generationRequestCommands.js";

/**
 * 删除预览：线程内请求数、就绪候选数、成员关系数、独占版本的个数与字节数、活动请求与任务数。
 *
 * `exclusiveVersionCount` 只统计「除本线程外没有别的活动成员关系、也没有别的请求引用」的版本——
 * 这些才是 purge 之后可能被 GC 回收的字节。
 */
export interface CreationThreadDeletionPreview {
  threadId: string;
  requestCount: number;
  readyCandidateCount: number;
  membershipCount: number;
  /** 只经本线程引用 → purge 后进入 GC 候选的版本数。 */
  exclusiveVersionCount: number;
  /** 上述独占版本的字节合计。 */
  exclusiveByteLength: number;
  /** 状态为 accepted/queued/running 的请求数；有它时 purge 会拒绝。 */
  activeRequestCount: number;
  /** 与活动请求数相同：任务由 TaskCenter 自己跟踪，首页的恢复事实是请求行。 */
  activeTaskCount: number;
}

/**
 * 预览删除影响；线程不存在或不属于该用户时返回 `{ ok: false, kind: "not_found" }`。
 *
 * 独占判定逐个版本查三处：本线程 scope 外的活动成员关系、其他线程的输入引用、其他线程未删除的输出引用；
 * 任一命中就不算独占。只读，不修改任何行。
 */
export function previewCreationThreadDeletion(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): { ok: true; preview: CreationThreadDeletionPreview } | { ok: false; kind: "not_found" } {
  const thread = getCreationThreadForUser(db, userId, threadId);
  if (!thread.ok) return { ok: false, kind: "not_found" };
  const requests = db
    .select({ id: generationRequests.id, state: generationRequests.state })
    .from(generationRequests)
    .where(eq(generationRequests.threadId, threadId))
    .all();
  const requestIds = requests.map((row) => row.id);
  const outputs = requestIds.length
    ? db
        .select({
          id: generationRequestOutputs.id,
          mediaVersionId: generationRequestOutputs.mediaVersionId,
          state: generationRequestOutputs.state,
        })
        .from(generationRequestOutputs)
        .where(inArray(generationRequestOutputs.requestId, requestIds))
        .all()
    : [];
  const versionIds = [
    ...new Set(
      outputs.map((row) => row.mediaVersionId).filter((id): id is string => typeof id === "string"),
    ),
  ];
  const versions = versionIds.length
    ? db.select().from(mediaAssetVersions).where(inArray(mediaAssetVersions.id, versionIds)).all()
    : [];
  // 版本算独占的条件：本线程 scope 外没有任何活动成员关系，也没有别的请求引用它。
  const threadScopeId = db
    .select({ scopeId: creationScopes.id })
    .from(creationScopes)
    .where(eq(creationScopes.id, thread.value.scopeId))
    .get()?.scopeId;
  let exclusiveVersionCount = 0;
  let exclusiveByteLength = 0;
  for (const version of versions) {
    const foreignMemberships = db
      .select({ id: mediaAssetMemberships.id })
      .from(mediaAssetMemberships)
      .where(
        and(
          eq(mediaAssetMemberships.mediaVersionId, version.id),
          eq(mediaAssetMemberships.state, "active"),
          threadScopeId ? sql`${mediaAssetMemberships.scopeId} <> ${threadScopeId}` : sql`1 = 1`,
        ),
      )
      .get();
    if (foreignMemberships) continue;
    const inputReference = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM generation_request_inputs i
         JOIN generation_requests r ON r.id = i.request_id
         WHERE i.media_version_id = ? AND r.thread_id <> ?`,
      )
      .get(version.id, threadId) as { count: number };
    if (inputReference.count > 0) continue;
    const otherRequestOutputs = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM generation_request_outputs o
          JOIN generation_requests r ON r.id = o.request_id
          WHERE o.media_version_id = ? AND r.thread_id <> ? AND o.state != 'deleted'`,
      )
      .get(version.id, threadId) as { count: number };
    if (otherRequestOutputs.count > 0) continue;
    exclusiveVersionCount++;
    exclusiveByteLength += version.byteLength;
  }
  const activeRequestCount = requests.filter((row) =>
    ["accepted", "queued", "running"].includes(row.state),
  ).length;
  return {
    ok: true,
    preview: {
      threadId,
      requestCount: requests.length,
      readyCandidateCount: outputs.filter((row) => row.state === "ready").length,
      membershipCount: versionIds.length,
      exclusiveVersionCount,
      exclusiveByteLength,
      activeRequestCount,
      // 任务由 TaskCenter 自己跟踪；首页的恢复事实是请求行，所以活动任务数直接镜像它。
      activeTaskCount: activeRequestCount,
    },
  };
}

/**
 * purge token 的密钥：优先取运行时 token 环境变量，否则退化为进程内常量 `in-process-<pid>`。
 *
 * 退化时同一进程内所有 token 共享这个种子，重启或换 pid 即失效；对一个破坏性确认来说可以接受。
 */
function purgeSecret(): string {
  return process.env.MARKARTLAND_RUNTIME_TOKEN || `in-process-${process.pid}`;
}

/**
 * 生成 purge token：对「线程 id + 该线程全部请求状态的串联 + 密钥」做 sha256，取前 32 个 hex 字符。
 *
 * 请求状态进哈希，所以签发之后线程状态再有变化，旧 token 就失效；同一线程同一状态下重复签发结果相同。
 */
export function createPurgeToken(db: MarkArtLandDb, threadId: string): string {
  const requestState = db.$client
    .prepare("SELECT group_concat(state) AS states FROM generation_requests WHERE thread_id = ?")
    .get(threadId) as { states: string | null };
  const payload = `${threadId}|${requestState.states ?? ""}`;
  return createHash("sha256").update(`${payload}|${purgeSecret()}`).digest("hex").slice(0, 32);
}

/** 校验 token：长度非空，且与按当前线程状态重新算出的值相等。 */
function validatePurgeToken(db: MarkArtLandDb, threadId: string, token: string): boolean {
  return token.length > 0 && token === createPurgeToken(db, threadId);
}

/** purge 结果：`ok: false` 的 `kind` 覆盖不存在、token 无效、仍有活动请求、线程未软删除四种拒绝。 */
export type PurgeCreationThreadResult =
  | {
      ok: true;
      purged: {
        requests: number;
        outputsDeleted: number;
        membershipsRemoved: number;
        versionsLeftToGc: number;
      };
    }
  | {
      ok: false;
      kind: "not_found" | "invalid_token" | "active_requests" | "thread_not_deleted";
    };

/**
 * 线程 purge：软删除之后、带确认 token 才执行；把 ready（与已标 deleted 的）输出改成 `deleted`、
 * 把本线程 scope 下的成员关系标成 `removed`，并给每个请求追加一条 `purged` 事件。
 *
 * 前置检查顺序不可换：线程存在 → 已软删除 → token 有效 → 没有活动请求，拒绝原因分别是
 * `not_found`、`thread_not_deleted`、`invalid_token`、`active_requests`。
 * 只改可见性与输出状态，字节仍由 GC 在保留期后回收。幂等只到状态层：重复 purge 会重复追加 `purged`
 * 事件，但不会重复删数据。
 */
export function purgeCreationThread(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  token: string,
): PurgeCreationThreadResult {
  // purge 针对已软删除的线程，普通读取会把它藏起来，所以要带 `includeDeleted`。
  const thread = getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
  if (!thread.ok) return { ok: false, kind: "not_found" };
  if (thread.value.deletedAt === 0) return { ok: false, kind: "thread_not_deleted" };
  if (!validatePurgeToken(db, threadId, token)) return { ok: false, kind: "invalid_token" };
  const requests = db
    .select({ id: generationRequests.id, state: generationRequests.state })
    .from(generationRequests)
    .where(eq(generationRequests.threadId, threadId))
    .all();
  const active = requests.filter((row) => ["accepted", "queued", "running"].includes(row.state));
  if (active.length > 0) return { ok: false, kind: "active_requests" };
  const requestIds = requests.map((row) => row.id);
  if (requestIds.length === 0) {
    return {
      ok: true,
      purged: { requests: 0, outputsDeleted: 0, membershipsRemoved: 0, versionsLeftToGc: 0 },
    };
  }
  const outputs = db
    .select({
      id: generationRequestOutputs.id,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
      state: generationRequestOutputs.state,
    })
    .from(generationRequestOutputs)
    .where(inArray(generationRequestOutputs.requestId, requestIds))
    .all();
  const versionIds = [
    ...new Set(
      outputs.map((row) => row.mediaVersionId).filter((id): id is string => typeof id === "string"),
    ),
  ];
  const timestamp = now();
  db.transaction((tx) => {
    for (const output of outputs) {
      if (output.state !== "deleted" && output.state !== "ready") continue;
      tx.update(generationRequestOutputs)
        .set({ state: "deleted", updatedAt: timestamp })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
    }
    // 成员关系挂在线程的 scope 上；移除可见性不是删字节——保留期后由 GC 决定。
    tx.update(mediaAssetMemberships)
      .set({ state: "removed", removedAt: timestamp })
      .where(
        and(
          eq(mediaAssetMemberships.scopeId, thread.value.scopeId),
          versionIds.length
            ? inArray(mediaAssetMemberships.mediaVersionId, versionIds)
            : sql`1 = 0`,
        ),
      )
      .run();
    for (const requestId of requestIds) {
      appendGenerationEvent(tx, requestId, "purged", { threadId });
    }
  });
  return {
    ok: true,
    purged: {
      requests: requests.length,
      outputsDeleted: outputs.filter((row) => row.state === "ready").length,
      membershipsRemoved: versionIds.length,
      versionsLeftToGc: versionIds.length,
    },
  };
}

/** 单候选删除结果：`kind` 覆盖输出不存在、已删除、当前状态不可删三种拒绝原因。 */
export type DeleteGenerationOutputResult =
  | { ok: true }
  | { ok: false; kind: "not_found" | "already_deleted" | "not_deletable" };

/**
 * 单个候选的永久删除（2026-09-25 新增）：候选卡上的删除按钮，区别于上面的线程级 purge。
 *
 * 把一行输出的状态改成 `deleted`——purge 用的同一个终态——所以界面上没有撤销入口；字节由 GC
 * 在没人再引用这个版本后回收，与其它到达该状态的路径一致（D-015：候选删除只是去掉成员关系，
 * 不立即删文件）。归属经线程 scope 判定，与首页其它读取同一可见性规则。`placeholder`/`materializing`
 * （还没有结果）返回 `not_deletable`，取消是另一件、尚未实现的事。
 */
export function deleteGenerationOutput(
  db: MarkArtLandDb,
  userId: string,
  outputId: string,
): DeleteGenerationOutputResult {
  const output = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      state: generationRequestOutputs.state,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.id, outputId))
    .get();
  if (!output) return { ok: false, kind: "not_found" };

  const request = db
    .select({ threadId: generationRequests.threadId })
    .from(generationRequests)
    .where(eq(generationRequests.id, output.requestId))
    .get();
  if (!request) return { ok: false, kind: "not_found" };

  // 归属经线程 scope 判定，与首页其它读取同一可见性规则（私有 scope 的 owner，或项目 owner）。
  const thread = getCreationThreadForUser(db, userId, request.threadId);
  if (!thread.ok) return { ok: false, kind: "not_found" };

  if (output.state === "deleted") return { ok: false, kind: "already_deleted" };
  // 还在生成的候选没有结果可删——取消是另一件、尚未实现的事，这个入口只删已完成的输出。
  if (output.state === "placeholder" || output.state === "materializing") {
    return { ok: false, kind: "not_deletable" };
  }

  db.transaction((tx) => {
    tx.update(generationRequestOutputs)
      .set({ state: "deleted", updatedAt: now() })
      .where(eq(generationRequestOutputs.id, outputId))
      .run();
    appendGenerationEvent(tx, output.requestId, "output_deleted", { outputId });
  });
  return { ok: true };
}

/** 便捷入口：软删除线程并返回 purge token，供 API 路由一次调用完成两步；线程不可见时返回 `not_found`。 */
export function requestCreationThreadDeletion(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): { ok: true; token: string } | { ok: false; kind: "not_found" } {
  const preview = previewCreationThreadDeletion(db, userId, threadId);
  if (!preview.ok) return { ok: false, kind: "not_found" };
  const deleted = softDeleteCreationThread(db, userId, threadId);
  if (!deleted.ok) return { ok: false, kind: "not_found" };
  return { ok: true, token: createPurgeToken(db, threadId) };
}
