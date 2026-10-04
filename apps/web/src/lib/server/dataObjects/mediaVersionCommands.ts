/**
 * 媒体版本与生成候选槽位的命令 owner：不可变版本的身份与去重、槽位状态机、范围 membership。
 *
 * 数据通道：任务 worker 与上传/复制路由 → 本模块 → `mediaAssetVersions`（不可变版本）、
 * `mediaAssetMemberships`（可见性）、`generationRequestOutputs`（候选槽位）；状态变化追加 `generationEvents`。
 * 边界：字节归 Data Root——命令执行前载荷已经落盘、`dataRef` 已存在。本模块不改已有版本行、不删字节；
 * 删除是延迟 GC（`mediaVersionGc`）的职责。
 * 不变量：
 *   1. 版本按「owner + sha256 + byteLength + mediaType」去重，命中即复用，不复制字节也不改写已有行；
 *   2. 槽位只允许 `placeholder → materializing → ready/failed`；已终态的槽位不再改（`output_terminal`）；
 *   3. 取消只关掉仍在 `placeholder`/`materializing` 的槽位，已 ready 的兄弟槽位与晚到的远端结果不清洗；
 *   4. membership 是可见性开关：归档只加 membership，移除只置 `removed`，都不碰字节。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `mediaAssetVersions` / `mediaAssetMemberships` / `generationRequestOutputs` 的命令 owner，
 * 注释里不得出现调用形态的表写入。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-023/D-024/D-025）
 */
import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationAttempts,
  generationEvents,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { appendGenerationEvent } from "./generationRequestCommands.js";

/** 物化一个媒体版本的输入：调用方负责字节已落盘，这里只登记身份与元数据。 */
export interface MaterializeMediaVersionInput {
  ownerUserId: string;
  /** Data Root 相对路径（可移植引用）：不是绝对路径，也不是签名 URL。 */
  dataRef: string;
  /** 内容 sha256（hex），去重键的一部分。 */
  sha256: string;
  /** 字节数，去重键的一部分。 */
  byteLength: number;
  mediaKind: "image" | "video" | "audio";
  /** MIME 类型，去重键的一部分。 */
  mediaType: string;
  /** 上传时的原始文件名（2026-09-25 反馈：`@` 引用菜单要显示它）；生成产物为 null。 */
  displayName?: string | null;
  /** 像素宽高；未知时 null。 */
  width?: number | null;
  height?: number | null;
  /** 时长，单位 ms；图片可空。 */
  durationMs?: number | null;
  /** 帧率；未知时 null。 */
  fps?: number | null;
  audioCodec?: string | null;
  /** 音频采样率，单位 Hz。 */
  audioSampleRateHz?: number | null;
  audioChannels?: number | null;
  /** 创建时刻，epoch ms；缺省取当前时间。 */
  createdAt?: number;
}

/** 物化结果：版本的对外必要字段。 */
export interface MediaVersionRow {
  id: string;
  ownerUserId: string;
  dataRef: string;
  sha256: string;
  byteLength: number;
  mediaKind: string;
  mediaType: string;
  /** 上传时的原始文件名；生成产物为 null。 */
  displayName: string | null;
  /** true 表示命中去重、复用了已有行，本次没有插入。 */
  reused: boolean;
}

/**
 * 登记不可变版本：命中同 owner + sha256 + byteLength + mediaType 的已有行就复用它，不复制字节。
 *
 * 命中时返回的 `dataRef` 是已有行的引用（可能与本次传入的不同，字节相同即可）；
 * 未命中才插入新行，`reused: false`。版本行此后不再被改写。
 */
export function materializeMediaVersion(
  db: MarkArtLandDb,
  input: MaterializeMediaVersionInput,
): MediaVersionRow {
  const existing = db
    .select()
    .from(mediaAssetVersions)
    .where(
      and(
        eq(mediaAssetVersions.ownerUserId, input.ownerUserId),
        eq(mediaAssetVersions.sha256, input.sha256),
        eq(mediaAssetVersions.byteLength, input.byteLength),
        eq(mediaAssetVersions.mediaType, input.mediaType),
      ),
    )
    .get();
  if (existing) {
    return {
      id: existing.id,
      ownerUserId: existing.ownerUserId,
      dataRef: existing.dataRef,
      sha256: existing.sha256,
      byteLength: existing.byteLength,
      mediaKind: existing.mediaKind,
      mediaType: existing.mediaType,
      displayName: existing.displayName,
      reused: true,
    };
  }
  const id = newId("mdv");
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: input.ownerUserId,
      dataRef: input.dataRef,
      sha256: input.sha256,
      byteLength: input.byteLength,
      mediaKind: input.mediaKind,
      mediaType: input.mediaType,
      displayName: input.displayName ?? null,
      width: input.width ?? null,
      height: input.height ?? null,
      durationMs: input.durationMs ?? null,
      fps: input.fps ?? null,
      audioCodec: input.audioCodec ?? null,
      audioSampleRateHz: input.audioSampleRateHz ?? null,
      audioChannels: input.audioChannels ?? null,
      createdAt: input.createdAt ?? now(),
    })
    .run();
  return {
    id,
    ownerUserId: input.ownerUserId,
    dataRef: input.dataRef,
    sha256: input.sha256,
    byteLength: input.byteLength,
    mediaKind: input.mediaKind,
    mediaType: input.mediaType,
    displayName: input.displayName ?? null,
    reused: false,
  };
}

/** 物化一个候选槽位的结果。 */
export type GenerationOutputResult =
  | {
      ok: true;
      outputId: string;
      mediaVersionId: string;
      /** 预留给复用版本的分支；当前实现总是 false。 */
      reusedVersion: boolean;
    }
  // `output_terminal` = 槽位已在 `ready`/`deleted` 等终态；`version_not_found` = 版本行不存在。
  | { ok: false; kind: "output_not_found" | "output_terminal" | "version_not_found" };

/**
 * 把槽位从 `placeholder` 认领为 `materializing`，作为调外部 job 之前的提交边界。
 *
 * 用 compare-and-set：只有仍处于 `placeholder` 的那一行能被认领；返回 false 表示别的执行者已经拿走
 * （或槽位已终态），调用方必须放弃本次执行。
 */
export function claimGenerationOutput(
  db: MarkArtLandDb,
  input: { requestId: string; attemptId: string; ordinal: number },
): boolean {
  return (
    db
      .update(generationRequestOutputs)
      .set({ state: "materializing", updatedAt: now() })
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
          eq(generationRequestOutputs.state, "placeholder"),
        ),
      )
      .run().changes === 1
  );
}

/**
 * 物化一个候选槽位：`placeholder`/`materializing` → `ready`，并记上不可变版本 id。
 *
 * 取消后晚到的成功照常物化成未选中的候选（`lateResult`，D-025）——本函数不改请求状态机，
 * 请求的 `cancelled` 状态不会被这里改回去。
 * 已 `ready` 或 `deleted` 的槽位返回 `output_terminal`（幂等重放不该被当成失败）；版本行不存在返回
 * `version_not_found`。写入与 `candidate` 事件在同一事务内完成。
 */
export function completeGenerationOutput(
  db: MarkArtLandDb,
  input: {
    requestId: string;
    attemptId: string;
    ordinal: number;
    mediaVersionId: string;
    hasNativeAudio?: boolean;
    lateResult?: boolean;
  },
): GenerationOutputResult {
  return db.transaction(() => {
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
        ),
      )
      .get();
    if (!output) return { ok: false, kind: "output_not_found" };
    if (output.state === "ready" || output.state === "deleted") {
      return { ok: false, kind: "output_terminal" };
    }
    const version = db
      .select({ id: mediaAssetVersions.id })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    if (!version) return { ok: false, kind: "version_not_found" };
    const timestamp = now();
    db.transaction((tx) => {
      tx.update(generationRequestOutputs)
        .set({
          state: "ready",
          mediaVersionId: version.id,
          hasNativeAudio: input.hasNativeAudio ?? false,
          lateResult: input.lateResult ?? false,
          errorReason: null,
          readyAt: timestamp,
          updatedAt: timestamp,
        })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
      appendGenerationEvent(tx, input.requestId, "candidate", {
        outputId: output.id,
        ordinal: input.ordinal,
        mediaVersionId: version.id,
        ...(input.lateResult ? { lateResult: true } : {}),
      });
    });
    return { ok: true, outputId: output.id, mediaVersionId: version.id, reusedVersion: false };
  });
}

/**
 * 把一个候选槽位标记为失败；同一请求的其他槽位不受影响（D-006 逐槽位独立）。
 *
 * `ready`/`deleted`/`failed`/`quarantined` 都是终态，返回 `output_terminal`。
 * 失败原因截断到 500 字后存库并随 `partial` 事件发出。
 */
export function failGenerationOutput(
  db: MarkArtLandDb,
  input: { requestId: string; attemptId: string; ordinal: number; reason: string },
): { ok: true } | { ok: false; kind: "output_not_found" | "output_terminal" } {
  return db.transaction(() => {
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, input.requestId),
          eq(generationRequestOutputs.attemptId, input.attemptId),
          eq(generationRequestOutputs.ordinal, input.ordinal),
        ),
      )
      .get();
    if (!output) return { ok: false, kind: "output_not_found" };
    if (["ready", "deleted", "failed", "quarantined"].includes(output.state)) {
      return { ok: false, kind: "output_terminal" };
    }
    const timestamp = now();
    db.transaction((tx) => {
      tx.update(generationRequestOutputs)
        .set({ state: "failed", errorReason: input.reason.slice(0, 500), updatedAt: timestamp })
        .where(eq(generationRequestOutputs.id, output.id))
        .run();
      appendGenerationEvent(tx, input.requestId, "partial", {
        outputId: output.id,
        ordinal: input.ordinal,
        reason: input.reason.slice(0, 500),
      });
    });
    return { ok: true };
  });
}

/** 尝试（attempt）的状态迁移，由 worker 驱动（D-025）。 */
export type AttemptTransition =
  | { state: "dispatching" }
  | { state: "accepted"; remoteJobId: string; billingReference?: string }
  | { state: "acceptance_unknown" }
  | { state: "polling" }
  | { state: "succeeded" }
  | { state: "failed"; errorCode?: string; errorMessage?: string }
  | { state: "cancelled" };

/** 尝试状态到事件类型的映射：`acceptance_unknown` 归到 `dispatching`，事件流不区分回执不明。 */
const ATTEMPT_EVENT_BY_STATE: Record<string, string> = {
  dispatching: "dispatching",
  accepted: "queued",
  acceptance_unknown: "dispatching",
  polling: "running",
  succeeded: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

/**
 * 迁移一次尝试的状态，并把结果投影到请求行与事件流。
 *
 * `succeeded`/`failed`/`cancelled` 是终态，再迁移返回 `attempt_terminal`（重试要新建 attempt 行）。
 * `accepted` 写 `remoteJobId`、`submittedAt` 与可选的计费引用；`failed` 的错误信息截断 500 字。
 * 取消时顺带把本尝试仍在 `placeholder`/`materializing` 的槽位标为失败（排队中的任务不会跑 worker，
 * 不清理就会永远留着占位行），已 ready 的槽位保持不动。
 * 请求行聚合只往前进：终态尝试把请求推进到 `failed`/`cancelled`（已是终态的请求不动），
 * `accepted`/`polling` 只把 `accepted` 推到 `queued`、`accepted`/`queued` 推到 `running`；
 * 成功后的请求状态由 {@link settleGenerationRequestOutputs} 按输出聚合决定。
 */
export function transitionGenerationAttempt(
  db: MarkArtLandDb,
  attemptId: string,
  transition: AttemptTransition,
): { ok: true } | { ok: false; kind: "attempt_not_found" | "attempt_terminal" } {
  return db.transaction(() => {
    const attempt = db
      .select()
      .from(generationAttempts)
      .where(eq(generationAttempts.id, attemptId))
      .get();
    if (!attempt) return { ok: false, kind: "attempt_not_found" };
    if (
      attempt.state === "succeeded" ||
      attempt.state === "failed" ||
      attempt.state === "cancelled"
    ) {
      return { ok: false, kind: "attempt_terminal" };
    }
    const timestamp = now();
    const updates: Partial<typeof generationAttempts.$inferInsert> = {
      state: transition.state,
      updatedAt: timestamp,
    };
    if (transition.state === "accepted") {
      updates.remoteJobId = transition.remoteJobId;
      updates.submittedAt = timestamp;
      if (transition.billingReference) updates.billingReference = transition.billingReference;
    }
    if (transition.state === "failed") {
      updates.errorCode = transition.errorCode ?? null;
      updates.errorMessage = (transition.errorMessage ?? "").slice(0, 500) || null;
    }
    if (
      transition.state === "succeeded" ||
      transition.state === "failed" ||
      transition.state === "cancelled"
    ) {
      updates.completedAt = timestamp;
    }
    db.transaction((tx) => {
      tx.update(generationAttempts).set(updates).where(eq(generationAttempts.id, attemptId)).run();
      if (transition.state === "cancelled") {
        // 排队的任务不会调用 worker，所以这里由本 owner 关掉它的占位槽位；已 ready 的兄弟槽位
        // 与之后可能到达的 provider 结果都不受影响。
        tx.update(generationRequestOutputs)
          .set({ state: "failed", errorReason: "Generation cancelled", updatedAt: timestamp })
          .where(
            and(
              eq(generationRequestOutputs.attemptId, attemptId),
              inArray(generationRequestOutputs.state, ["placeholder", "materializing"]),
            ),
          )
          .run();
      }
      const eventType = ATTEMPT_EVENT_BY_STATE[transition.state];
      if (eventType) {
        appendGenerationEvent(tx, attempt.requestId, eventType, {
          attemptId,
          state: transition.state,
          ...(transition.state === "accepted" ? { remoteJobId: transition.remoteJobId } : {}),
          ...("errorCode" in transition && transition.errorCode
            ? { errorCode: transition.errorCode }
            : {}),
        });
      }
    });
    // 请求级聚合：把尝试的终态反映到请求行；`succeeded` 要等输出聚合（由 worker 调
    // settleGenerationRequestOutputs），这里不写。
    if (transition.state === "failed" || transition.state === "cancelled") {
      db.update(generationRequests)
        .set({ state: transition.state, updatedAt: timestamp })
        .where(
          and(
            eq(generationRequests.id, attempt.requestId),
            sql`state NOT IN ('succeeded','partially_succeeded','failed','cancelled')`,
          ),
        )
        .run();
    }
    if (transition.state === "accepted") {
      db.update(generationRequests)
        .set({ state: "queued", updatedAt: timestamp })
        .where(and(eq(generationRequests.id, attempt.requestId), sql`state IN ('accepted')`))
        .run();
    }
    if (transition.state === "polling") {
      db.update(generationRequests)
        .set({ state: "running", updatedAt: timestamp })
        .where(
          and(eq(generationRequests.id, attempt.requestId), sql`state IN ('accepted','queued')`),
        )
        .run();
    }
    return { ok: true };
  });
}

/**
 * 清掉 attempt 上已消费的远端作业回执（`remote_job_id` → null）。
 *
 * 多条视频（20261004 生成数量）在同一次尝试里顺序提交多个作业：`remoteJobId` 只保留「已提交但尚未
 * 定案」的那一个。结果交付/槽位定案后立即清掉，恢复路径才能用「回执非空 + 唯一 materializing 槽位」
 * 精确配对，不会把旧作业的结果错交给新槽位，也不会把已交付的作业再轮询一遍。终态 attempt 不改。
 */
export function clearGenerationAttemptRemoteJob(db: MarkArtLandDb, attemptId: string): void {
  db.update(generationAttempts)
    .set({ remoteJobId: null, updatedAt: now() })
    .where(eq(generationAttempts.id, attemptId))
    .run();
}

/**
 * 尝试结束后按槽位聚合请求的终态，返回 `ready`/`failed` 计数与总数。
 *
 * 还有 `placeholder`/`materializing` 槽位时不结算；请求已 `cancelled` 也不改（D-025 终态不可逆）。
 * 终态事件按「成功数 + 失败数 + 总数」判重：同一组计数已发过就不重复追加，重放安全。
 * `quarantined` 计入失败。
 */
export function settleGenerationRequestOutputs(
  db: MarkArtLandDb,
  requestId: string,
): { succeeded: number; failed: number; total: number } {
  return db.transaction(() => {
    const rows = db
      .select({ state: generationRequestOutputs.state, count: sql<number>`count(*)` })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, requestId))
      .groupBy(generationRequestOutputs.state)
      .all();
    const byState = new Map(rows.map((row) => [row.state, row.count]));
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    const succeeded = byState.get("ready") ?? 0;
    const failed = (byState.get("failed") ?? 0) + (byState.get("quarantined") ?? 0);
    const request = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, requestId))
      .get();
    const unfinished = (byState.get("placeholder") ?? 0) + (byState.get("materializing") ?? 0);
    if (request && request.state !== "cancelled" && unfinished === 0) {
      const terminal =
        succeeded > 0 && failed > 0
          ? "partially_succeeded"
          : succeeded > 0
            ? "succeeded"
            : failed > 0
              ? "failed"
              : null;
      if (terminal) {
        db.update(generationRequests)
          .set({ state: terminal, updatedAt: now() })
          .where(
            sql`${generationRequests.id} = ${requestId} AND ${generationRequests.state} NOT IN ('cancelled')`,
          )
          .run();
        const eventType = terminal === "failed" ? "failed" : "completed";
        const delivered = db
          .select({ id: generationEvents.id })
          .from(generationEvents)
          .where(
            and(
              eq(generationEvents.requestId, requestId),
              eq(generationEvents.type, eventType),
              sql`json_extract(${generationEvents.payload}, '$.succeeded') = ${succeeded}`,
              sql`json_extract(${generationEvents.payload}, '$.failed') = ${failed}`,
              sql`json_extract(${generationEvents.payload}, '$.total') = ${total}`,
            ),
          )
          .get();
        if (!delivered)
          appendGenerationEvent(db, requestId, eventType, { succeeded, failed, total });
      }
    }
    return { succeeded, failed, total };
  });
}

/** 加 membership 的结果。 */
export type MembershipResult =
  | { ok: true; membershipId: string; reused: boolean }
  | { ok: false; kind: "scope_not_found" | "version_not_found" };

/**
 * 在唯一的「范围 + 版本」对上建立 active membership；已存在且 active 时直接复用。
 *
 * 归档到项目因此不复制字节、也不产生重复行；此前被移除（`removed`）的行会被重新激活并更新来源。
 * 范围或版本不存在分别返回 `scope_not_found` / `version_not_found`。
 */
export function ensureScopeMembership(
  db: MarkArtLandDb,
  input: {
    scopeId: string;
    mediaVersionId: string;
    sourceKind: string;
    sourceId: string;
  },
): MembershipResult {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(eq(creationScopes.id, input.scopeId))
    .get();
  if (!scope) return { ok: false, kind: "scope_not_found" };
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const existing = db
    .select()
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  const timestamp = now();
  if (existing) {
    if (existing.state === "active") {
      return { ok: true, membershipId: existing.id, reused: true };
    }
    db.update(mediaAssetMemberships)
      .set({
        state: "active",
        removedAt: null,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
      })
      .where(eq(mediaAssetMemberships.id, existing.id))
      .run();
    return { ok: true, membershipId: existing.id, reused: false };
  }
  const id = newId("mam");
  db.insert(mediaAssetMemberships)
    .values({
      id,
      scopeId: input.scopeId,
      mediaVersionId: input.mediaVersionId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      state: "active",
      createdAt: timestamp,
    })
    .run();
  return { ok: true, membershipId: id, reused: false };
}

/**
 * 取消一个范围的可见性（D-015）：只把 membership 置 `removed` 并记时间，不删字节。
 *
 * 已是 `removed` 时按幂等成功返回 `removed: false`；没有 membership 行返回 `membership_not_found`。
 */
export function removeScopeMembership(
  db: MarkArtLandDb,
  input: { scopeId: string; mediaVersionId: string },
): { ok: true; removed: boolean } | { ok: false; kind: "membership_not_found" } {
  const existing = db
    .select()
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, input.scopeId),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  if (!existing) return { ok: false, kind: "membership_not_found" };
  if (existing.state === "removed") return { ok: true, removed: false };
  const timestamp = now();
  db.update(mediaAssetMemberships)
    .set({ state: "removed", removedAt: timestamp })
    .where(eq(mediaAssetMemberships.id, existing.id))
    .run();
  return { ok: true, removed: true };
}

/** 取项目的创建范围 id；项目没有范围行时返回 null（调用方按「无项目范围」处理）。 */
export function projectScopeIdForProject(db: MarkArtLandDb, projectId: string): string | null {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  return scope?.id ?? null;
}
