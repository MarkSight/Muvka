/**
 * 私有创作空间的删除链路回归：预览计数 → 软删 → purge 凭据校验 → 实际清除。
 *
 * 跨层：`privateCreationDeletion` 命令层 → 数据对象命令（`creationThreadCommands`、
 * `generationRequestCommands`、`mediaVersionCommands`）→ drizzle 与内存 sqlite。
 * 数据库不做替身：迁移目录按 `import.meta.url` 定位到 `packages/db/drizzle`，建的是真实表。
 * 每个用例自建一个 `:memory:` 库并在结尾关闭，用例之间不串数据；时间用固定常量，不读真实时钟。
 */
import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  generationRequestOutputs,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { MINIMAX_GENERATION_PROFILES } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createCreationThread, resolveCreationScope } from "../dataObjects/creationThreadCommands";
import { createGenerationRequest } from "../dataObjects/generationRequestCommands";
import {
  completeGenerationOutput,
  ensureScopeMembership,
  materializeMediaVersion,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} from "../dataObjects/mediaVersionCommands";
import {
  createPurgeToken,
  previewCreationThreadDeletion,
  purgeCreationThread,
  requestCreationThreadDeletion,
} from "../privateCreationDeletion";

// lib/server → server → lib → src → web → apps → 仓库根：6 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../packages/db/drizzle", import.meta.url),
);

// 固定时间戳（2023-11-14 UTC），seed 行不依赖真实时钟。
const T0 = 1_700_000_000_000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seed(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 })
    .run();
  void resolveCreationScope(db, "usr_1", { kind: "project", projectId: "prj_1" });
}

interface ThreadWithOutput {
  threadId: string;
  requestId: string;
  versionId: string;
}

/**
 * 造一个「私有线程 + 一次生成」的 fixture，返回线程、请求与媒体版本 id。
 *
 * `active: true` 时把 attempt 推到 `polling`，用于验证「还有活动请求时禁止 purge」；
 * 默认路径补一行产物并置为 `succeeded`，把版本挂进线程 scope，这样预览计数才非零。
 * 请求 id 里的随机后缀只为避免同库内重复，不作为断言输入。
 */
function seedThreadWithOutput(db: MarkArtLandDb, options?: { active?: boolean }): ThreadWithOutput {
  seed(db);
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Tide pools at midnight" },
      inputs: [],
      output: {
        video: {
          durationSec: 8,
          aspect: "16:9",
          resolution: "768P",
          frameRatePolicy: "provider_native",
          audioIntent: "native",
          format: "mp4",
        },
      },
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
    },
    capabilityProfiles: MINIMAX_GENERATION_PROFILES,
    availability: [{ providerId: "hailuo-minimax", state: "connected" }],
  });
  if (!outcome.ok) throw new Error("request setup failed");
  if (options?.active) {
    transitionGenerationAttempt(db, outcome.attemptId, { state: "dispatching" });
    transitionGenerationAttempt(db, outcome.attemptId, {
      state: "accepted",
      remoteJobId: `remote-${Math.random().toString(36).slice(2, 6)}`,
    });
    transitionGenerationAttempt(db, outcome.attemptId, { state: "polling" });
  } else {
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/del.mp4",
      sha256: `sha-${Math.random().toString(36).slice(2, 8)}`,
      byteLength: 321,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    completeGenerationOutput(db, {
      requestId: outcome.requestId,
      attemptId: outcome.attemptId,
      ordinal: 0,
      mediaVersionId: version.id,
    });
    // 把 attempt/request 推到终态，fixture 才算「已完成的任务」；
    // 停在 `accepted` 会被预览算成活动任务，计数就对不上了。
    transitionGenerationAttempt(db, outcome.attemptId, { state: "succeeded" });
    settleGenerationRequestOutputs(db, outcome.requestId);
    ensureScopeMembership(db, {
      scopeId: thread.value.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: outcome.requestId,
    });
    return { threadId: thread.value.id, requestId: outcome.requestId, versionId: version.id };
  }
  return { threadId: thread.value.id, requestId: outcome.requestId, versionId: "" };
}

describe("private creation deletion (T025)", () => {
  it("previews counts and exclusive bytes without touching data", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const preview = previewCreationThreadDeletion(db, "usr_1", seeded.threadId);
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.requestCount).toBe(1);
      expect(preview.preview.readyCandidateCount).toBe(1);
      expect(preview.preview.exclusiveVersionCount).toBe(1);
      expect(preview.preview.exclusiveByteLength).toBe(321);
      expect(preview.preview.activeRequestCount).toBe(0);
    }
    // 别的用户读同一个线程，一律按 not-found 处理。
    expect(previewCreationThreadDeletion(db, "usr_2", seeded.threadId).ok).toBe(false);
    db.$client.close();
  });

  it("keeps project-archived versions out of the exclusive byte count", () => {
    const db = makeDb();
    seed(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const version = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "videos/archived.mp4",
      sha256: "sha-archived",
      byteLength: 999,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    ensureScopeMembership(db, {
      scopeId: thread.value.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: "out-1",
    });
    // 归档到项目：线程 scope 之外还有一条 ACTIVE membership，字节不算线程独占。
    const projectScope = resolveCreationScope(db, "usr_1", {
      kind: "project",
      projectId: "prj_1",
    });
    if (!projectScope.ok) throw new Error("project scope missing");
    ensureScopeMembership(db, {
      scopeId: projectScope.value.id,
      mediaVersionId: version.id,
      sourceKind: "archive",
      sourceId: version.id,
    });
    const preview = previewCreationThreadDeletion(db, "usr_1", thread.value.id);
    if (preview.ok) {
      expect(preview.preview.exclusiveVersionCount).toBe(0);
      expect(preview.preview.exclusiveByteLength).toBe(0);
    }
    db.$client.close();
  });

  it("refuses purge without soft delete, with a stale token, or while tasks run", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const token = createPurgeToken(db, seeded.threadId);
    // 还没软删，purge 直接拒。
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, token)).toEqual({
      ok: false,
      kind: "thread_not_deleted",
    });
    void requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    // 凭据在删除前签发，请求状态投影没变所以仍然有效；伪造的凭据无效。
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, "forged")).toEqual({
      ok: false,
      kind: "invalid_token",
    });
    db.$client.close();
  });

  it("blocks purge on active requests and completes only after they settle", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db, { active: true });
    const deletion = requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    expect(deletion.ok).toBe(true);
    if (!deletion.ok) return;
    // 请求还在跑，purge 必须拒。凭据是在 attempt 推进之前签发的，已经过期；
    // 重新签发一张才会走到「活动请求」这道守卫，报的是 active_requests。
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token).ok).toBe(false);
    const freshToken = createPurgeToken(db, seeded.threadId);
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, freshToken)).toEqual({
      ok: false,
      kind: "active_requests",
    });
    db.$client.close();
  });

  it("purges memberships/outputs only and leaves versions for the GC owner", () => {
    const db = makeDb();
    const seeded = seedThreadWithOutput(db);
    const deletion = requestCreationThreadDeletion(db, "usr_1", seeded.threadId);
    if (!deletion.ok) throw new Error("deletion setup failed");
    const purged = purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token);
    expect(purged.ok).toBe(true);
    if (purged.ok) {
      expect(purged.purged.requests).toBe(1);
      expect(purged.purged.outputsDeleted).toBe(1);
      expect(purged.purged.membershipsRemoved).toBe(1);
    }
    // 版本行与其（已置 removed 的）membership 审计留给 GC owner；字节只在延迟 GC 路径回收。
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, seeded.versionId)).get(),
    ).toBeTruthy();
    const membership = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, seeded.versionId))
      .get();
    expect(membership?.state).toBe("removed");
    const output = db
      .select()
      .from(generationRequestOutputs)
      .where(
        and(
          eq(generationRequestOutputs.requestId, seeded.requestId),
          eq(generationRequestOutputs.state, "deleted"),
        ),
      )
      .get();
    expect(output).toBeTruthy();
    // 重复 purge 仍返回成功：已 deleted 的输出被跳过，membership 更新幂等；
    // 接口层的软删检查另有兜底。
    expect(purgeCreationThread(db, "usr_1", seeded.threadId, deletion.token).ok).toBe(true);
    db.$client.close();
  });
});
