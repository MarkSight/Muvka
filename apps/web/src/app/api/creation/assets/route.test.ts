import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/creation/assets` 与 `/api/media-versions/[id]/copy-to-project` 的路由级契约测试
 * （任务 T-E05-F05-030，契约 C-007/C-008，设计来源 D-008/D-014/D-023）。
 *
 * 真实 SQLite（`:memory:`）+ 真实 command + 真实 route；只打桩 cookie 会话，因为 `next/headers` 的
 * `cookies()` 在 vitest 下没有请求作用域（与 `creation/threads/route.test.ts` 同一套夹具）。
 * 覆盖两个面：素材集合的四个标签页（private/project/session + 分页与过滤），以及媒体版本
 * 「先预览后确认」的两步归档。
 * 时间统一用固定 `T0`（2023-11-14T22:13:20Z）与 `T0+1`/`T0+2`，让 keyset 排序有确定的期望值。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  createDb,
  runMigrations,
  creationScopes,
  creationThreads,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationAttempts,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  users,
} = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { POST: POST_COPY } = await import("@/app/api/media-versions/[id]/copy-to-project/route");
const { createCreationThread, resolveCreationScope } = await import(
  "@/lib/server/dataObjects/creationThreadCommands"
);
const { materializeMediaVersion, ensureScopeMembership } = await import(
  "@/lib/server/dataObjects/mediaVersionCommands"
);
const { createGenerationRequest } = await import(
  "@/lib/server/dataObjects/generationRequestCommands"
);
const { MINIMAX_GENERATION_PROFILES } = await import("@markartland/providers");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();

const ASSETS_URL = "http://localhost/api/creation/assets";
const T0 = 1_700_000_000_000;
let versionSeq = 0;

/** `beforeEach` 会连项目一起清掉，所以每个用例都要重新铺 `prj_1`（usr_1）与 `prj_2`（usr_2）。 */
function seedProjects(): void {
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: T0, updatedAt: T0 },
    ])
    .run();
}

/**
 * 物化一个媒体版本并返回 id。`dataRef`/`sha256` 带 `secret-`、`hash-` 前缀是刻意的：
 * 下面有用例断言响应体里不出现这些片段。`mediaKind` 决定 `mediaType` 与是否有 `durationMs`。
 */
function seedMediaVersion(
  ownerUserId: string,
  mediaKind: "image" | "video" = "video",
  createdAt = T0,
): string {
  versionSeq += 1;
  const version = materializeMediaVersion(db, {
    ownerUserId,
    // dataRef 只留在服务端，DTO 不得泄露。
    dataRef: `creation/${ownerUserId}/secret-${versionSeq}.mp4`,
    sha256: `hash-${versionSeq}`,
    byteLength: 1000 + versionSeq,
    mediaKind,
    mediaType: mediaKind === "video" ? "video/mp4" : "image/png",
    width: 1920,
    height: 1080,
    durationMs: mediaKind === "video" ? 8000 : null,
    createdAt,
  });
  return version.id;
}

function privateScopeId(userId = "usr_1"): string {
  const scope = resolveCreationScope(db, userId, { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  return scope.value.id;
}

function projectScopeId(projectId: string): string {
  const scope = resolveCreationScope(db, "usr_1", { kind: "project", projectId });
  if (!scope.ok) throw new Error("project scope setup failed");
  return scope.value.id;
}

/** 项目作用域下的全部归档行 id，用来断言「预览零写入」「重复提交只留一行」。 */
function projectMembershipIds(projectId: string): string[] {
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  if (!scope) return [];
  return db
    .select({ id: mediaAssetMemberships.id })
    .from(mediaAssetMemberships)
    .where(eq(mediaAssetMemberships.scopeId, scope.id))
    .all()
    .map((row) => row.id);
}

function createPrivateThread(userId = "usr_1"): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function videoRecipe() {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "黄昏时分的城市天际线延时摄影" },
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

function getAssets(query = "") {
  return GET(new Request(`${ASSETS_URL}${query}`));
}

function copyToProject(mediaVersionId: string, body: unknown) {
  return POST_COPY(
    new Request(`http://localhost/api/media-versions/${mediaVersionId}/copy-to-project`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: mediaVersionId }) },
  );
}

interface MediaVersionItem {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
}

// 允许出现在 DTO 里的字段全集：任何新增键都会让「不泄露物理路径/哈希」那条用例失败。
const DTO_KEYS = [
  "id",
  "mediaKind",
  "mediaType",
  "byteLength",
  "width",
  "height",
  "durationMs",
  "fps",
  "hasAudioTrack",
  "createdAt",
  "sourceKind",
  "displayName",
].sort();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // 按外键顺序清表（`foreign_keys=ON`，restrict 边指向作用域与版本行，父表最后清）。
  db.delete(generationRequestInputs).run();
  db.delete(generationRequestOutputs).run();
  db.delete(generationAttempts).run();
  db.delete(generationEvents).run();
  db.delete(generationRequests).run();
  db.delete(mediaAssetMemberships).run();
  db.delete(mediaAssetVersions).run();
  db.delete(creationThreads).run();
  db.delete(creationScopes).run();
  db.delete(projects).run();
  seedProjects();
});

describe("GET /api/creation/assets", () => {
  it("pages the private tab with a stable keyset cursor", async () => {
    // 三条版本按 createdAt 递增插入，列表按时间倒序：第一页两条（最新的两条），第二页剩一条。
    const scopeId = privateScopeId();
    const ids = [
      seedMediaVersion("usr_1", "video", T0),
      seedMediaVersion("usr_1", "video", T0 + 1),
      seedMediaVersion("usr_1", "video", T0 + 2),
    ];
    for (const id of ids) {
      ensureScopeMembership(db, {
        scopeId,
        mediaVersionId: id,
        sourceKind: "upload",
        sourceId: id,
      });
    }

    const page1 = await getAssets("?tab=private&limit=2");
    expect(page1.status).toBe(200);
    const page1Body = (await page1.json()) as {
      items: MediaVersionItem[];
      nextCursor: string | null;
    };
    expect(page1Body.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await getAssets(
      `?tab=private&limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
    );
    expect(page2.status).toBe(200);
    const page2Body = (await page2.json()) as {
      items: MediaVersionItem[];
      nextCursor: string | null;
    };
    expect(page2Body.items.map((item) => item.id)).toEqual([ids[0]]);
    expect(page2Body.nextCursor).toBeNull();
  });

  it("exposes only opaque metadata — no physical path, hash or data ref", async () => {
    const scopeId = privateScopeId();
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });

    const body = (await (await getAssets("?tab=private")).json()) as {
      items: MediaVersionItem[];
    };
    expect(body.items).toHaveLength(1);
    expect(Object.keys(body.items[0]!).sort()).toEqual(DTO_KEYS);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("secret-"); // dataRef 片段
    expect(serialized).not.toContain("hash-"); // sha256 取值
    expect(serialized).not.toContain("sha256");
  });

  it("filters the private tab by mediaKind", async () => {
    const scopeId = privateScopeId();
    const videoId = seedMediaVersion("usr_1", "video", T0);
    const imageId = seedMediaVersion("usr_1", "image", T0 + 1);
    for (const id of [videoId, imageId]) {
      ensureScopeMembership(db, {
        scopeId,
        mediaVersionId: id,
        sourceKind: "upload",
        sourceId: id,
      });
    }

    const body = (await (await getAssets("?tab=private&mediaKind=image")).json()) as {
      items: MediaVersionItem[];
    };
    expect(body.items.map((item) => item.id)).toEqual([imageId]);
  });

  it("lists the project tab after the ownership check", async () => {
    const scopeId = projectScopeId("prj_1");
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId,
      mediaVersionId: versionId,
      sourceKind: "archive",
      sourceId: versionId,
    });

    const response = await getAssets("?tab=project&projectId=prj_1");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: MediaVersionItem[] };
    expect(body.items.map((item) => item.id)).toEqual([versionId]);
  });

  it("reads foreign, missing and deleted projects as not found", async () => {
    expect((await getAssets("?tab=project&projectId=prj_2")).status).toBe(404);
    expect((await getAssets("?tab=project&projectId=prj_missing")).status).toBe(404);
    // 软删项目同样不可见：`deletedAt` 非零即视为已删。
    db.update(projects).set({ deletedAt: 1 }).where(eq(projects.id, "prj_1")).run();
    expect((await getAssets("?tab=project&projectId=prj_1")).status).toBe(404);
  });

  it("lists the session tab for the owner's ready outputs", async () => {
    // session 标签页列的是「本线程请求里已就绪的输出」：先建请求拿到占位输出槽，再把它指到
    // 一个真实媒体版本并置 `state: "ready"`。
    const threadId = createPrivateThread();
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId,
      clientRequestId: "crq_session_1",
      recipe: videoRecipe(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: [{ providerId: "hailuo-minimax", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("request setup failed");
    const versionId = seedMediaVersion("usr_1", "video", T0);
    const placeholder = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, outcome.requestId))
      .get();
    db.update(generationRequestOutputs)
      .set({ mediaVersionId: versionId, state: "ready", updatedAt: T0 })
      .where(eq(generationRequestOutputs.id, placeholder!.id))
      .run();

    const response = await getAssets(`?tab=session&threadId=${threadId}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: MediaVersionItem[] };
    expect(body.items.map((item) => item.id)).toEqual([versionId]);
  });

  it("reads foreign and missing session threads as not found", async () => {
    const threadId = createPrivateThread(); // 属于 usr_1
    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await getAssets(`?tab=session&threadId=${threadId}`)).status).toBe(404);
    expect((await getAssets("?tab=session&threadId=thr_missing")).status).toBe(404);
  });

  it("rejects malformed queries with invalid_input", async () => {
    // 缺 tab、未知 tab、session 缺 threadId、project 缺 projectId、limit 越界或非数字、
    // mediaKind 不在枚举内——都归 400。
    expect((await getAssets("")).status).toBe(400);
    expect((await getAssets("?tab=bogus")).status).toBe(400);
    expect((await getAssets("?tab=session")).status).toBe(400);
    expect((await getAssets("?tab=project")).status).toBe(400);
    expect((await getAssets("?tab=private&limit=0")).status).toBe(400);
    expect((await getAssets("?tab=private&limit=abc")).status).toBe(400);
    expect((await getAssets("?tab=private&mediaKind=pdf")).status).toBe(400);
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await getAssets("?tab=private")).status).toBe(401);
  });
});

describe("POST /api/media-versions/[id]/copy-to-project", () => {
  it("previews without writing, then commits idempotently on the membership pair", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    const targetScopeId = projectScopeId("prj_1");

    // 不带 `confirm` 只出计划：预览不写任何归档行。
    const preview = await copyToProject(versionId, { targetProjectId: "prj_1" });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      preview: {
        mediaVersionId: string;
        targetProjectId: string;
        targetScopeId: string;
        newMembership: boolean;
        noByteCopy: boolean;
        lineageVersionIds: string[];
      };
    };
    expect(previewBody.preview).toEqual({
      mediaVersionId: versionId,
      targetProjectId: "prj_1",
      targetScopeId,
      newMembership: true,
      noByteCopy: true,
      lineageVersionIds: [],
    });
    expect(projectMembershipIds("prj_1")).toHaveLength(0);

    const commit = await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      commit: {
        mediaVersionId: string;
        targetScopeId: string;
        membershipId: string;
        reused: boolean;
        lineageCommitted: number;
      };
    };
    expect(commitBody.commit).toMatchObject({
      mediaVersionId: versionId,
      targetScopeId,
      reused: false,
      lineageCommitted: 0,
    });
    expect(projectMembershipIds("prj_1")).toHaveLength(1);

    // 重放提交：`(scope, version)` 唯一对命中已有行，回 `reused: true` 且不新增行。
    const replay = await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      commit: { membershipId: string; reused: boolean };
    };
    expect(replayBody.commit.reused).toBe(true);
    expect(replayBody.commit.membershipId).toBe(commitBody.commit.membershipId);
    expect(projectMembershipIds("prj_1")).toHaveLength(1);
  });

  it("previews lineage siblings only when includeLineage is requested", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    const siblingId = seedMediaVersion("usr_1", "video", T0 + 1);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    // 归档前项目作用域必须存在（`beforeEach` 清掉了作用域；守卫读的是作用域而不是项目行），
    // 这里只为建出作用域行，返回值不用。
    projectScopeId("prj_1");
    // 把两个版本挂成同一个冻结请求的输入行 → 它们互为血缘兄弟。
    const threadId = createPrivateThread();
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId,
      clientRequestId: "crq_lineage_1",
      recipe: videoRecipe(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: [{ providerId: "hailuo-minimax", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("request setup failed");
    db.insert(generationRequestInputs)
      .values([
        {
          id: "gri_lineage_a",
          requestId: outcome.requestId,
          mediaVersionId: versionId,
          role: "reference",
          ordinal: 0,
          frozenHash: "hash-a",
          sourceScopeId: privateScopeId(),
          createdAt: T0,
        },
        {
          id: "gri_lineage_b",
          requestId: outcome.requestId,
          mediaVersionId: siblingId,
          role: "reference",
          ordinal: 1,
          frozenHash: "hash-b",
          sourceScopeId: privateScopeId(),
          createdAt: T0,
        },
      ])
      .run();

    const plain = (await (await copyToProject(versionId, { targetProjectId: "prj_1" })).json()) as {
      preview: { lineageVersionIds: string[] };
    };
    expect(plain.preview.lineageVersionIds).toEqual([]);

    const withLineage = await copyToProject(versionId, {
      targetProjectId: "prj_1",
      includeLineage: true,
    });
    expect(withLineage.status).toBe(200);
    const lineageBody = (await withLineage.json()) as {
      preview: { lineageVersionIds: string[] };
    };
    expect(lineageBody.preview.lineageVersionIds).toEqual([siblingId]);
  });

  it("reads unknown, invisible and unauthorized targets as not found without writing", async () => {
    const versionId = seedMediaVersion("usr_1", "video", T0);
    ensureScopeMembership(db, {
      scopeId: privateScopeId(),
      mediaVersionId: versionId,
      sourceKind: "upload",
      sourceId: versionId,
    });
    // 他人的版本：只在 usr_2 的私有作用域里可见，对当前用户必须 404。
    const foreignVersion = seedMediaVersion("usr_2", "video", T0 + 1);
    ensureScopeMembership(db, {
      scopeId: privateScopeId("usr_2"),
      mediaVersionId: foreignVersion,
      sourceKind: "upload",
      sourceId: foreignVersion,
    });

    expect((await copyToProject("mdv_missing", { targetProjectId: "prj_1" })).status).toBe(404);
    expect((await copyToProject(foreignVersion, { targetProjectId: "prj_1" })).status).toBe(404);
    expect((await copyToProject(versionId, { targetProjectId: "prj_2" })).status).toBe(404);
    db.update(projects).set({ deletedAt: 1 }).where(eq(projects.id, "prj_1")).run();
    expect(
      (await copyToProject(versionId, { targetProjectId: "prj_1", confirm: true })).status,
    ).toBe(404);

    expect(projectMembershipIds("prj_1")).toHaveLength(0);
  });

  it("rejects forged ownership fields with invalid_input (strict body)", async () => {
    // `userId`/`scopeId`/`projectId` 都由服务端从登录态与目标项目推导，strict body 必须拒收。
    const versionId = seedMediaVersion("usr_1", "video", T0);
    for (const forged of [
      { targetProjectId: "prj_1", userId: "usr_2" },
      { targetProjectId: "prj_1", scopeId: "scs_forge" },
      { targetProjectId: "prj_1", projectId: "prj_2" },
    ]) {
      const response = await copyToProject(versionId, forged);
      expect(response.status).toBe(400);
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await copyToProject("mdv_x", { targetProjectId: "prj_1" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});
