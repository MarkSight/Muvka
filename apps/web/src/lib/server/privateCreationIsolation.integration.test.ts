import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  ensureCreationScopeBackfill,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { MINIMAX_GENERATION_PROFILES } from "@markartland/providers";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditCreationScopeProjection,
  repairCreationScopeProjection,
} from "./dataObjects/creationScopeAudit";
import {
  createCreationThread,
  getCreationThreadForUser,
  resolveCreationScope,
} from "./dataObjects/creationThreadCommands";
import {
  createGenerationRequest,
  getGenerationRequestForUser,
} from "./dataObjects/generationRequestCommands";
import {
  commitArchiveToProject,
  listPrivateMediaVersions,
} from "./dataObjects/mediaMembershipCommands";
import {
  completeGenerationOutput,
  ensureScopeMembership,
  materializeMediaVersion,
  removeScopeMembership,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} from "./dataObjects/mediaVersionCommands";
import {
  collectGarbageMediaVersions,
  previewGarbageMediaVersions,
} from "./dataObjects/mediaVersionGc";
import { purgeCreationThread, requestCreationThreadDeletion } from "./privateCreationDeletion";

/*
 * T-E07-F01-040 集成 Harness（D-015/D-022/D-023/D-024）。
 *
 * 双用户（usr_1/usr_2，各持 1 个项目）+ 真实 SQLite（:memory: + runMigrations），
 * 不 mock SQL、不 mock 命令层：旧行回填、跨用户隔离、冻结引用、membership/软删、
 * 零引用 GC 与投影审计全部走真实约束——非法插入必须真实 throw。
 */

// lib/server → server → lib → src → web → apps → 仓库根：5 层。
const DRIZZLE_DIR = fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url));

const T0 = 1_700_000_000_000;
const VIDEO_BYTES = new Uint8Array([0x66, 0x6b, 0x70, 0x34, 0x30, 0x32, 0x32]); // "fkp4022"
const VIDEO_SHA256 = createHash("sha256").update(VIDEO_BYTES).digest("hex");
const BULK_LEGACY_CANDIDATES = 1000;

const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string }[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as Journal;
}

/** 上一发布版的迁移目录（idx <= 9：creation home 表与 scope 投影落地之前）。 */
function previousReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-t040-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  const legacyEntries = journal().entries.filter((entry) => entry.idx <= 9);
  for (const entry of legacyEntries) {
    copyFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries: legacyEntries }),
  );
  return folder;
}

afterEach(() => {
  while (temporaryFolders.length) {
    rmSync(temporaryFolders.pop()!, { recursive: true, force: true });
  }
});

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seedUsersAndProjects(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "P2", createdAt: T0, updatedAt: T0 },
    ])
    .run();
}

interface SeedVersion {
  id: string;
  dataRef: string;
}

function seedVideoVersion(
  db: MarkArtLandDb,
  ownerUserId: string,
  sha256 = VIDEO_SHA256,
): SeedVersion {
  const version = materializeMediaVersion(db, {
    ownerUserId,
    dataRef: `creation/${ownerUserId}/clip-${sha256}.mp4`,
    sha256,
    byteLength: VIDEO_BYTES.byteLength,
    mediaKind: "video",
    mediaType: "video/mp4",
    durationMs: 8000,
  });
  return { id: version.id, dataRef: version.dataRef };
}

function videoRecipe() {
  return {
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
  };
}

function referenceRecipe(mediaVersionId: string, frozenHash: string) {
  return {
    modality: "video",
    mode: "reference",
    prompt: { text: "把参考画面合成为一段连续镜头" },
    inputs: [{ mediaVersionId, role: "reference_image", ordinal: 0, frozenHash }],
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
  };
}

interface FrozenRequestIds {
  requestId: string;
  attemptId: string;
  threadId: string;
  scopeId: string;
}

function createPrivateThread(db: MarkArtLandDb, userId: string): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function createPrivateRequest(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  clientRequestId: string,
  recipe: unknown,
): FrozenRequestIds {
  const outcome = createGenerationRequest(db, {
    userId,
    threadId,
    clientRequestId,
    recipe,
    capabilityProfiles: MINIMAX_GENERATION_PROFILES,
    availability: [{ providerId: "hailuo-minimax", state: "connected" }],
  });
  if (!outcome.ok) {
    throw new Error(`request setup failed: ${JSON.stringify(outcome)}`);
  }
  return {
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    threadId,
    scopeId: outcome.scopeId,
  };
}

function createPrivateRequestOutcome(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  clientRequestId: string,
  recipe: unknown,
) {
  return createGenerationRequest(db, {
    userId,
    threadId,
    clientRequestId,
    recipe,
    capabilityProfiles: MINIMAX_GENERATION_PROFILES,
    availability: [{ providerId: "hailuo-minimax", state: "connected" }],
  });
}

/** 把 attempt/request 推到终态 succeeded（真实命令路径，purge/审计前置）。 */
function settleRequestSucceeded(db: MarkArtLandDb, ids: FrozenRequestIds): void {
  const transitioned = transitionGenerationAttempt(db, ids.attemptId, { state: "succeeded" });
  if (!transitioned.ok) throw new Error(`attempt settle failed: ${transitioned.kind}`);
  settleGenerationRequestOutputs(db, ids.requestId);
}

function versionRowCount(db: MarkArtLandDb, sha256: string): number {
  return (
    db.$client
      .prepare("SELECT COUNT(*) AS count FROM media_asset_versions WHERE sha256 = ?")
      .get(sha256) as { count: number }
  ).count;
}

function privateScopeId(db: MarkArtLandDb, userId: string): string {
  const scope = resolveCreationScope(db, userId, { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  return scope.value.id;
}

function projectScopeId(db: MarkArtLandDb, projectId: string): string {
  const scope = resolveCreationScope(db, "usr_1", { kind: "project", projectId });
  if (!scope.ok) throw new Error("project scope setup failed");
  return scope.value.id;
}

// ---------------------------------------------------------------------------
// 1. 旧库回填（previousReleaseMigrations + 旧行 → runMigrations → 回填 + 对账）
// ---------------------------------------------------------------------------

describe("旧库回填：project scope、scope_id 投影与对账报告（D-022）", () => {
  it("从上一发布版旧库回填两个用户的 project scope 与 1000+ 行投影，报告计数精确且重复执行零增量", () => {
    const db = createDb(":memory:");
    runMigrations(db, previousReleaseMigrations());
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('usr_1', 'alice', 'h', 'user', 'en', 1),
        ('usr_2', 'bob', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES
        ('prj_1', 'usr_1', 'Drama A', 10, 10),
        ('prj_2', 'usr_2', 'Promo B', 11, 11);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES
        ('t1', 'prj_1', 'video_generation', 'pending', '{}', 20),
        ('t2', 'prj_2', 'image_generation', 'pending', '{}', 21),
        ('t_ghost', 'ghost', 'video_generation', 'pending', '{}', 22);
    `);
    // 旧库规模：1000 条 media_candidates 旧行（双项目各 500）+ 2 条显式行。
    const insertCandidate = db.$client.prepare(
      `INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, state, created_at)
       VALUES (?, ?, 'asset', 'a1', 'image', 'idle', 30)`,
    );
    db.$client.transaction(() => {
      for (let index = 0; index < BULK_LEGACY_CANDIDATES; index++) {
        insertCandidate.run(`c_bulk_${index}`, index % 2 === 0 ? "prj_1" : "prj_2");
      }
    })();
    db.$client.exec(`
      INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, state, created_at) VALUES
        ('c1', 'prj_1', 'storyboard', 'sb1', 'video', 'idle', 31),
        ('c2', 'prj_2', 'storyboard', 'sb2', 'video', 'idle', 32);
    `);
    const taskColumnNames = () =>
      (db.$client.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(
        (column) => column.name,
      );
    expect(taskColumnNames()).not.toContain("scope_id");

    runMigrations(db, DRIZZLE_DIR);

    // project scopes 按确定性 id 回填，owner 镜像 projects.user_id。
    const scopes = db.$client
      .prepare("SELECT id, kind, owner_user_id, project_id FROM creation_scopes ORDER BY id")
      .all() as { id: string; kind: string; owner_user_id: string; project_id: string | null }[];
    expect(scopes).toEqual([
      { id: "scs-proj-prj_1", kind: "project", owner_user_id: "usr_1", project_id: "prj_1" },
      { id: "scs-proj-prj_2", kind: "project", owner_user_id: "usr_2", project_id: "prj_2" },
    ]);
    // scope_id 投影全量落位（含 1000 行规模），旧列保持原样。
    const projectedTasks = db.$client
      .prepare(
        "SELECT COUNT(*) AS count FROM tasks WHERE scope_id IN ('scs-proj-prj_1','scs-proj-prj_2')",
      )
      .get() as { count: number };
    expect(projectedTasks.count).toBe(2);
    const projectedCandidates = db.$client
      .prepare(
        `SELECT COUNT(*) AS count FROM media_candidates
         WHERE scope_id IN ('scs-proj-prj_1','scs-proj-prj_2')`,
      )
      .get() as { count: number };
    expect(projectedCandidates.count).toBe(BULK_LEGACY_CANDIDATES + 2);
    for (const column of ["project_id", "retry_count", "max_retries", "payload"]) {
      expect(taskColumnNames()).toContain(column);
    }
    // 幽灵 projectId 行保持 NULL 且不被伪造私人 scope。
    const ghostScope = db.$client
      .prepare("SELECT scope_id FROM tasks WHERE id = 't_ghost'")
      .get() as { scope_id: string | null };
    expect(ghostScope.scope_id).toBeNull();
    const privateScopes = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes WHERE kind = 'private'")
      .get() as { count: number };
    expect(privateScopes.count).toBe(0);

    // 对账报告计数精确：不可解析行留在报告里，已回填行为零增量。
    const report = ensureCreationScopeBackfill(db);
    expect(report).toEqual({
      projectScopesCreated: 0,
      tasksBackfilled: 0,
      candidatesBackfilled: 0,
      tasksUnknownProject: 1,
      candidatesUnknownProject: 0,
      tasksMissingScope: 1,
      candidatesMissingScope: 0,
    });
    // 重复执行（再来一轮 runMigrations）零增量、不产生重复 scope。
    runMigrations(db, DRIZZLE_DIR);
    const scopeCount = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes")
      .get() as { count: number };
    expect(scopeCount.count).toBe(2);
    const repeatReport = ensureCreationScopeBackfill(db);
    expect(repeatReport).toEqual(report);
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// DB 约束真实生效（不 mock、不绕过：非法插入必须 throw）
// ---------------------------------------------------------------------------

describe("creation-home 表约束真实生效", () => {
  it("非法 scope kind、private+projectId、负字节数、removed 无 removedAt、悬空外键全部被 SQLite 拒绝", () => {
    const db = makeDb();
    seedUsersAndProjects(db);

    // creation_scopes kind CHECK。
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at) VALUES ('scs_bad', 'studio', 'usr_1', NULL, 1)",
        )
        .run(),
    ).toThrow();
    // private scope 不得携带 projectId（owner check）。
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at) VALUES ('scs_bad2', 'private', 'usr_1', 'prj_1', 1)",
        )
        .run(),
    ).toThrow();

    seedVideoVersion(db, "usr_1");

    // media_asset_versions 字节数 CHECK。
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO media_asset_versions (id, owner_user_id, data_ref, sha256, byte_length, media_kind, media_type, created_at) VALUES ('mdv_neg', 'usr_1', 'creation/x.mp4', 'sha-neg', -1, 'video', 'video/mp4', 1)",
        )
        .run(),
    ).toThrow();

    // membership 状态机 CHECK：removed 必须带 removedAt；state 只许 active/removed。
    const scopeId = privateScopeId(db, "usr_1");
    const versionRow = db.select().from(mediaAssetVersions).get();
    if (!versionRow) throw new Error("version setup failed");
    expect(() =>
      db
        .insert(mediaAssetMemberships)
        .values({
          id: "mam_bad1",
          scopeId,
          mediaVersionId: versionRow.id,
          sourceKind: "upload",
          sourceId: "x",
          state: "removed",
          removedAt: null,
          createdAt: 1,
        })
        .run(),
    ).toThrow();
    expect(() =>
      db
        .insert(mediaAssetMemberships)
        .values({
          id: "mam_bad2",
          scopeId,
          mediaVersionId: versionRow.id,
          sourceKind: "upload",
          sourceId: "x",
          state: "archived",
          createdAt: 1,
        })
        .run(),
    ).toThrow();

    // generation_request_inputs 双外键 RESTRICT：悬空 request / 悬空 version 拒绝。
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO generation_request_inputs (id, request_id, media_version_id, role, ordinal, frozen_hash, source_scope_id, created_at) VALUES ('gri_bad', 'greq_missing', 'mdv_ghost', 'reference_image', 0, 'h', 'scs_x', 1)",
        )
        .run(),
    ).toThrow();
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// 2. 跨用户隔离：thread / request / 资产查询统一 not_found
// ---------------------------------------------------------------------------

describe("跨用户隔离（统一 not_found，D-022）", () => {
  it("usr_2 对 usr_1 的 thread、request 与私人资产读取全部不可见", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    const threadId = createPrivateThread(db, "usr_1");
    const ids = createPrivateRequest(db, "usr_1", threadId, "crq_iso_1", videoRecipe());
    const version = seedVideoVersion(db, "usr_1");
    const membership = ensureScopeMembership(db, {
      scopeId: ids.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: ids.requestId,
    });
    expect(membership.ok).toBe(true);
    // usr_2 也有自己的私人 scope 与资产，隔离不是"空库"造成的假象。
    const foreignThreadId = createPrivateThread(db, "usr_2");
    const foreignVersion = seedVideoVersion(db, "usr_2", "sha-foreign");
    ensureScopeMembership(db, {
      scopeId: privateScopeId(db, "usr_2"),
      mediaVersionId: foreignVersion.id,
      sourceKind: "upload",
      sourceId: foreignVersion.id,
    });

    // thread：越权读 = not_found（DomainFailure code）。
    const foreignThread = getCreationThreadForUser(db, "usr_2", threadId);
    expect(foreignThread.ok).toBe(false);
    if (!foreignThread.ok) expect(foreignThread.code).toBe("not_found");
    // request：命令层 kind=thread_not_found；route 的 failureResponse 把它折叠为 404
    // not_found（统一 404，见 api/generations/route.ts）。
    const foreignRequest = getGenerationRequestForUser(db, "usr_2", ids.requestId);
    expect(foreignRequest.ok).toBe(false);
    if (!foreignRequest.ok) expect(foreignRequest.kind).toBe("thread_not_found");
    // 私人资产 tab：usr_2 只看到自己的版本，绝不出现 usr_1 的。
    const foreignPage = listPrivateMediaVersions(db, { userId: "usr_2" });
    expect(foreignPage.items.map((item) => item.id)).toEqual([foreignVersion.id]);
    const ownPage = listPrivateMediaVersions(db, { userId: "usr_1" });
    expect(ownPage.items.map((item) => item.id)).toEqual([version.id]);
    // usr_2 的 thread 创建不受影响（隔离不是破坏）。
    expect(foreignThreadId).toBeTruthy();
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// 3. 冻结引用：frozenHash 服务端裁决 + 版本行被引用钉住
// ---------------------------------------------------------------------------

describe("冻结引用（D-024：input.frozenHash 来自版本行，RESTRICT 钉住被引用版本）", () => {
  it("client 伪造 hash 被版本行 sha256 覆盖；悬空/越权引用被拒；被引用版本删不掉", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    const threadId = createPrivateThread(db, "usr_1");
    const version = seedVideoVersion(db, "usr_1");

    // client 传假 hash：落库的 frozen_hash 必须来自 media_asset_versions.sha256。
    const ids = createPrivateRequest(
      db,
      "usr_1",
      threadId,
      "crq_frozen_1",
      referenceRecipe(version.id, "client-forged-hash"),
    );
    const inputRow = db.$client
      .prepare(
        "SELECT media_version_id, frozen_hash, source_scope_id FROM generation_request_inputs WHERE request_id = ?",
      )
      .get(ids.requestId) as {
      media_version_id: string;
      frozen_hash: string;
      source_scope_id: string;
    };
    expect(inputRow.media_version_id).toBe(version.id);
    expect(inputRow.frozen_hash).toBe(VIDEO_SHA256);
    expect(inputRow.frozen_hash).not.toBe("client-forged-hash");
    expect(inputRow.source_scope_id).toBe(ids.scopeId);

    // 悬空版本引用：input_version_missing（route 映射为 422）。
    expect(
      createPrivateRequestOutcome(
        db,
        "usr_1",
        threadId,
        "crq_frozen_missing",
        referenceRecipe("mdv_ghost", VIDEO_SHA256),
      ),
    ).toMatchObject({ ok: false, kind: "input_version_missing" });

    // 越权版本引用：usr_2 拥有、usr_1 scope 无 active membership → input_version_forbidden。
    const foreignVersion = seedVideoVersion(db, "usr_2", "sha-foreign-frozen");
    expect(
      createPrivateRequestOutcome(
        db,
        "usr_1",
        threadId,
        "crq_frozen_forbidden",
        referenceRecipe(foreignVersion.id, VIDEO_SHA256),
      ),
    ).toMatchObject({ ok: false, kind: "input_version_forbidden" });

    // 被引用的版本行删不掉：RESTRICT 外键真实生效。
    expect(() =>
      db.delete(mediaAssetVersions).where(eq(mediaAssetVersions.id, version.id)).run(),
    ).toThrow();
    // 未被引用的版本可以删除；删除后再引用 → input_version_missing。
    const disposable = seedVideoVersion(db, "usr_1", "sha-disposable");
    db.delete(mediaAssetVersions).where(eq(mediaAssetVersions.id, disposable.id)).run();
    expect(
      createPrivateRequestOutcome(
        db,
        "usr_1",
        threadId,
        "crq_frozen_deleted",
        referenceRecipe(disposable.id, VIDEO_SHA256),
      ),
    ).toMatchObject({ ok: false, kind: "input_version_missing" });
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// 4. membership + 软删/purge（D-015：删除隐藏不删字节）
// ---------------------------------------------------------------------------

describe("membership 归档与软删（D-015/D-023）", () => {
  it("共享 hash 不复制版本行；归档只建 membership；软删 thread 后版本行仍在、membership 语义保持", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    const threadId = createPrivateThread(db, "usr_1");
    const ids = createPrivateRequest(db, "usr_1", threadId, "crq_arc_1", videoRecipe());
    const version = seedVideoVersion(db, "usr_1");
    const completed = completeGenerationOutput(db, {
      requestId: ids.requestId,
      attemptId: ids.attemptId,
      ordinal: 0,
      mediaVersionId: version.id,
      hasNativeAudio: true,
    });
    expect(completed.ok).toBe(true);
    ensureScopeMembership(db, {
      scopeId: ids.scopeId,
      mediaVersionId: version.id,
      sourceKind: "generation_output",
      sourceId: ids.requestId,
    });

    // 同 hash 再物化：复用同一版本行，绝不复制字节/行。
    const duplicate = materializeMediaVersion(db, {
      ownerUserId: "usr_1",
      dataRef: "creation/usr_1/again.mp4",
      sha256: VIDEO_SHA256,
      byteLength: VIDEO_BYTES.byteLength,
      mediaKind: "video",
      mediaType: "video/mp4",
    });
    expect(duplicate.reused).toBe(true);
    expect(duplicate.id).toBe(version.id);
    expect(versionRowCount(db, VIDEO_SHA256)).toBe(1);

    // 归档到项目：建立项目 membership，版本行数不变（无字节复制）。
    const targetScopeId = projectScopeId(db, "prj_1");
    expect(
      commitArchiveToProject(db, {
        mediaVersionId: version.id,
        targetProjectId: "prj_1",
        includeLineage: false,
      }),
    ).toMatchObject({
      ok: true,
      commit: { mediaVersionId: version.id, targetScopeId, reused: false, lineageCommitted: 0 },
    });
    expect(versionRowCount(db, VIDEO_SHA256)).toBe(1);
    expect(
      commitArchiveToProject(db, {
        mediaVersionId: version.id,
        targetProjectId: "prj_1",
        includeLineage: false,
      }),
    ).toMatchObject({ ok: true, commit: { reused: true } });

    // 软删 thread：版本行仍在，membership 不动，thread 对普通读隐藏。
    settleRequestSucceeded(db, ids);
    const deletion = requestCreationThreadDeletion(db, "usr_1", threadId);
    expect(deletion.ok).toBe(true);
    if (!deletion.ok) throw new Error("deletion setup failed");
    const threadRow = db.$client
      .prepare("SELECT deleted_at FROM creation_threads WHERE id = ?")
      .get(threadId) as { deleted_at: number };
    expect(threadRow.deleted_at).toBeGreaterThan(0);
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, version.id)).get(),
    ).toBeTruthy();
    const memberships = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, version.id))
      .all();
    expect(memberships).toHaveLength(2);
    expect(memberships.every((row) => row.state === "active")).toBe(true);
    expect(getCreationThreadForUser(db, "usr_1", threadId).ok).toBe(false);

    // purge 读取已软删 thread 须走 includeDeleted（T027 hide-deleted × T025
    // purge 的互斥曾为已知回归，已在 privateCreationDeletion.ts 修复并回写）。
    expect(purgeCreationThread(db, "usr_1", threadId, deletion.token)).toMatchObject({
      ok: true,
      purged: { requests: 1, outputsDeleted: 1, membershipsRemoved: 1 },
    });

    // purge 已把私人 membership 置为 removed（D-015：membership removed ≠ 字节删除）。
    const afterPurge = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, version.id))
      .all();
    const purgedPrivate = afterPurge.find((row) => row.scopeId === ids.scopeId);
    const projectMembership = afterPurge.find((row) => row.scopeId === targetScopeId);
    expect(purgedPrivate).toMatchObject({ state: "removed" });
    expect(purgedPrivate?.removedAt).toBeGreaterThan(0);
    // 幂等：对已移除的 membership 再次调用 removed=false。
    expect(
      removeScopeMembership(db, { scopeId: ids.scopeId, mediaVersionId: version.id }),
    ).toMatchObject({ ok: true, removed: false });
    // 项目 membership 仍然活跃：归档是独立可见性关系。
    expect(projectMembership).toMatchObject({ state: "active", removedAt: null });
    // 版本行留待 GC，不被删除流程回收。
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, version.id)).get(),
    ).toBeTruthy();
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// 5. 零引用 GC（D-023：注入 fake discarder）
// ---------------------------------------------------------------------------

describe("零引用 GC（D-023，注入 fake discarder）", () => {
  it("唯一 membership removed 且推过保留期的版本被回收；项目 membership 或输入引用钉住的版本不回收", async () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    const projectScope = projectScopeId(db, "prj_1");
    const privateScope = privateScopeId(db, "usr_1");

    // V1：唯一私人 membership → remove 后可回收。
    const collectible = seedVideoVersion(db, "usr_1", "sha-collectible");
    ensureScopeMembership(db, {
      scopeId: privateScope,
      mediaVersionId: collectible.id,
      sourceKind: "upload",
      sourceId: collectible.id,
    });
    // V2：私人 + 项目双重 membership → 项目引用钉住，不回收。
    const pinned = seedVideoVersion(db, "usr_1", "sha-pinned");
    ensureScopeMembership(db, {
      scopeId: privateScope,
      mediaVersionId: pinned.id,
      sourceKind: "upload",
      sourceId: pinned.id,
    });
    ensureScopeMembership(db, {
      scopeId: projectScope,
      mediaVersionId: pinned.id,
      sourceKind: "archive",
      sourceId: pinned.id,
    });
    // V3：作为另一请求的冻结输入被引用 → 不回收。
    const inputPinned = seedVideoVersion(db, "usr_1", "sha-input-pinned");
    ensureScopeMembership(db, {
      scopeId: privateScope,
      mediaVersionId: inputPinned.id,
      sourceKind: "upload",
      sourceId: inputPinned.id,
    });
    const threadId = createPrivateThread(db, "usr_1");
    const ids = createPrivateRequest(
      db,
      "usr_1",
      threadId,
      "crq_gc_input",
      referenceRecipe(inputPinned.id, "sha-input-pinned"),
    );
    expect(ids.requestId).toBeTruthy();

    // 移除三个版本的私人 membership（V2 的项目 membership 保留）。
    for (const candidate of [collectible, pinned, inputPinned]) {
      expect(
        removeScopeMembership(db, { scopeId: privateScope, mediaVersionId: candidate.id }),
      ).toMatchObject({ ok: true, removed: true });
    }

    const futureNow = Date.now() + 8 * 24 * 60 * 60 * 1000; // 推过 7 天保留期
    const preview = previewGarbageMediaVersions(db, { now: futureNow });
    expect(preview.scanned).toBe(3);
    expect(preview.eligible.map((candidate) => candidate.id)).toEqual([collectible.id]);

    const handedToDiscarder: Array<{ id: string; dataRef: string }> = [];
    const report = await collectGarbageMediaVersions(db, {
      now: futureNow,
      discard: (_db, dataRef, versionId) => {
        handedToDiscarder.push({ id: versionId, dataRef });
      },
    });
    expect(report.scanned).toBe(3);
    expect(report.discarded).toEqual([{ id: collectible.id, dataRef: collectible.dataRef }]);
    expect(report.failed).toEqual([]);
    expect(handedToDiscarder).toEqual([{ id: collectible.id, dataRef: collectible.dataRef }]);
    // DB 行为：V1 行 + 其 removed membership 被清理；V2/V3 行仍在。
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, collectible.id)).get(),
    ).toBeUndefined();
    expect(
      db
        .select()
        .from(mediaAssetMemberships)
        .where(eq(mediaAssetMemberships.mediaVersionId, collectible.id))
        .all(),
    ).toHaveLength(0);
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, pinned.id)).get(),
    ).toBeTruthy();
    expect(
      db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, inputPinned.id)).get(),
    ).toBeTruthy();
    // 复扫：可回收集合清空（V2/V3 仍被钉住）。
    const secondPreview = previewGarbageMediaVersions(db, { now: futureNow });
    expect(secondPreview.eligible).toEqual([]);
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// 6. 投影审计：错配检出 → repair 幂等归零（D-022，只读审计 + 显式修复）
// ---------------------------------------------------------------------------

describe("projectId 兼容投影审计与修复（D-022）", () => {
  it("人为错配 task.scope_id 被 audit 报为 mismatched，repair 幂等归零且孤儿不动", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    // 先落 scope（runMigrations 后手动回填），再种投影行。
    expect(ensureCreationScopeBackfill(db).projectScopesCreated).toBe(2);
    const scopePrj1 = projectScopeId(db, "prj_1");
    const scopePrj2 = projectScopeId(db, "prj_2");
    db.$client.exec(`
      INSERT INTO tasks (id, project_id, scope_id, type, state, payload, created_at) VALUES
        ('t1', 'prj_1', NULL, 'video_generation', 'pending', '{}', 20),
        ('t2', 'prj_2', '${scopePrj1}', 'image_generation', 'pending', '{}', 21),
        ('t_orphan', 'prj_1', 'scs_vanished', 'video_generation', 'pending', '{}', 22);
      INSERT INTO media_candidates (id, project_id, scope_id, target_kind, target_id, media_kind, state, created_at) VALUES
        ('c1', 'prj_1', NULL, 'asset', 'a1', 'image', 'idle', 30);
    `);

    const report = auditCreationScopeProjection(db);
    expect(report.counts).toEqual({
      tasksScanned: 3,
      mediaCandidatesScanned: 1,
      missing: 2,
      mismatched: 1,
      danglingScope: 1,
      unresolvableProject: 0,
    });
    expect(report.mismatched).toEqual([
      {
        table: "tasks",
        rowId: "t2",
        projectId: "prj_2",
        scopeId: scopePrj1,
        expectedScopeId: scopePrj2,
      },
    ]);
    expect(report.missing.map((issue) => issue.rowId).sort()).toEqual(["c1", "t1"]);

    // 修复：missing + mismatched 且期望 scope 可推导的行全部重推导；dangling 不动。
    const repair = repairCreationScopeProjection(db);
    expect(repair.repaired).toBe(3);
    expect(repair.remaining.counts).toEqual({
      tasksScanned: 3,
      mediaCandidatesScanned: 1,
      missing: 0,
      mismatched: 0,
      danglingScope: 1,
      unresolvableProject: 0,
    });
    const t2Scope = db.$client.prepare("SELECT scope_id FROM tasks WHERE id = 't2'").get() as {
      scope_id: string;
    };
    expect(t2Scope.scope_id).toBe(scopePrj2);
    // 幂等：第二次修复 repaired=0。
    const repeatRepair = repairCreationScopeProjection(db);
    expect(repeatRepair.repaired).toBe(0);
    expect(repeatRepair.remaining.counts.mismatched).toBe(0);
    // 孤儿投影不被修复吞掉：留给人工/迁移处理。
    const orphan = db.$client.prepare("SELECT scope_id FROM tasks WHERE id = 't_orphan'").get() as {
      scope_id: string;
    };
    expect(orphan.scope_id).toBe("scs_vanished");
    db.$client.close();
  });
});
