import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * T-E07-F03-042 私人/项目端到端 API Harness（D-002/D-004/D-007/D-008）。
 *
 * route 级端到端：mock auth（next/headers cookies() 在 vitest 无请求作用域）+
 * 真实 SQLite（:memory: + runMigrations）+ 真实 TaskCenter + 真实命令层与
 * requireProject——不 mock SQL/命令层。route 层不触网：本 harness 的断言到
 * "任务已按 scope/projectId 正确入队"为止，provider 派发由 T041 的 fake
 * contract 矩阵与 scopeTaskSubmission.test.ts 的 fake-fetch worker 路径覆盖；
 * SSE 恢复语义用命令层把请求推进到终态后验证（同一命令路径即 worker 路径）。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  comfyApiFiles,
  createDb,
  runMigrations,
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  providerConfigs,
  tasks,
  users,
} = await import("@markartland/db");
const db = createDb(":memory:");
const { TaskCenter } = await import("@markartland/tasks");
const taskCenter = new TaskCenter(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db, taskCenter }) }));

const { POST: POST_THREAD } = await import("@/app/api/creation/threads/route");
const { POST: POST_GENERATION } = await import("@/app/api/generations/route");
const { GET: GET_STREAM } = await import("@/app/api/generations/[requestId]/stream/route");
const { POST: POST_COPY } = await import("@/app/api/media-versions/[id]/copy-to-project/route");

const {
  completeGenerationOutput,
  ensureScopeMembership,
  materializeMediaVersion,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} = await import("@/lib/server/dataObjects/mediaVersionCommands");
const { resolveCreationScope } = await import("@/lib/server/dataObjects/creationThreadCommands");
const { registerWorkers } = await import("@/lib/server/workers");
const { TaskType } = await import("@markartland/shared");

// lib/server → server → lib → src → web → apps → 仓库根：5 层。
const DRIZZLE_DIR = fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url));

runMigrations(db, DRIZZLE_DIR);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: 2, updatedAt: 2 },
  ])
  .run();
// The registry now points only at the local ComfyUI connection (2026-09-13) —
// a submission needs a real enabled provider_configs row, like production.
db.insert(providerConfigs)
  .values([
    {
      id: "pcf_test_comfyui",
      providerId: "comfyui",
      userId: null,
      enabled: true,
      inputValues: { baseUrl: "http://127.0.0.1:8188" },
    },
  ])
  .run();

// D-004: submissions freeze their comfy workflow binding — the pinned rows
// must exist for the profiles to resolve (like a registered deployment).
const { COMFYUI_LOCAL_WORKFLOW_IDS } = await import("@markartland/providers");
db.insert(comfyApiFiles)
  .values(
    (
      [
        ["image", "image", COMFYUI_LOCAL_WORKFLOW_IDS.image],
        ["video", "h3-i2v", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v],
        ["video", "h3-t2v", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v],
        ["video", "h3-ref2va", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigARef2va],
      ] as const
    ).map(([kind, name, id], index) => ({
      id,
      name,
      kind,
      json: JSON.stringify({
        "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      }),
      status: "ready",
      createdAt: index + 1,
    })),
  )
  .run();

// Text-only H3 drafts run on the dedicated Config A text-to-video workflow.
const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_9dd4d011930123fe";

const THREADS_URL = "http://localhost/api/creation/threads";
const GENERATIONS_URL = "http://localhost/api/generations";

let versionSeq = 0;

interface SubmitResponseBody {
  requestId: string;
  attemptId: string;
  taskId: string;
  threadId: string;
  reused: boolean;
  chosenProfile: { providerId: string; modelName: string } | null;
}

function postThread(body: unknown) {
  return POST_THREAD(
    new Request(THREADS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function postGeneration(body: unknown) {
  return POST_GENERATION(
    new Request(GENERATIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function getStream(requestId: string, lastEventId?: number) {
  return GET_STREAM(
    new Request(`${GENERATIONS_URL}/${requestId}/stream`, {
      headers: lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) },
    }),
    { params: Promise.resolve({ requestId }) },
  );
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

async function createThreadViaApi(
  scope: { kind: "private" } | { kind: "project"; projectId: string },
): Promise<string> {
  const response = await postThread({ scope });
  expect(response.status).toBe(200);
  const { thread } = (await response.json()) as { thread: { id: string } };
  return thread.id;
}

async function submitViaApi(
  threadId: string,
  requestId: string,
  recipe: unknown,
): Promise<SubmitResponseBody> {
  const response = await postGeneration({ threadId, recipe, requestId });
  expect(response.status).toBe(200);
  return (await response.json()) as SubmitResponseBody;
}

function videoRecipe(overrides: { prompt?: string; audioIntent?: "silent" | "native" } = {}) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: overrides.prompt ?? "黄昏时分的城市天际线延时摄影" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: "768P",
        frameRatePolicy: "provider_native",
        audioIntent: overrides.audioIntent ?? "native",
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

function seedPrivateAsset(sha256: string): { id: string; sha256: string } {
  versionSeq += 1;
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: `creation/usr_1/private-${versionSeq}.mp4`,
    sha256,
    byteLength: 2048 + versionSeq,
    mediaKind: "video",
    mediaType: "video/mp4",
    durationMs: 8000,
  });
  const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  const membership = ensureScopeMembership(db, {
    scopeId: scope.value.id,
    mediaVersionId: version.id,
    sourceKind: "upload",
    sourceId: version.id,
  });
  if (!membership.ok) throw new Error("membership setup failed");
  return { id: version.id, sha256: version.sha256 };
}

function privateScopeId(): string {
  const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  return scope.value.id;
}

function projectScopeId(projectId: string): string {
  const scope = resolveCreationScope(db, "usr_1", { kind: "project", projectId });
  if (!scope.ok) throw new Error("project scope setup failed");
  return scope.value.id;
}

function taskRows(): (typeof tasks.$inferSelect)[] {
  return db.select().from(tasks).all();
}

function sseEvents(body: string): Array<{ id: number; event: string }> {
  return [...body.matchAll(/id: (\d+)\nevent: ([a-z_]+)/g)].map((match) => ({
    id: Number(match[1]),
    event: match[2] ?? "",
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // FK-safe wipe（foreign_keys=ON；restrict 边指向 scopes/versions）。
  db.delete(tasks).run();
  db.delete(generationRequestInputs).run();
  db.delete(generationRequestOutputs).run();
  db.delete(generationAttempts).run();
  db.delete(generationEvents).run();
  db.delete(generationRequests).run();
  db.delete(mediaAssetMemberships).run();
  db.delete(mediaAssetVersions).run();
  db.delete(creationThreads).run();
  db.delete(creationScopes).run();
});

// ---------------------------------------------------------------------------
// 1. 私人提交：零项目创建 + scope 投影 + 幂等重放 + 409
// ---------------------------------------------------------------------------

describe("私人提交端到端（D-002/D-022/D-024）", () => {
  it("登录 usr_1 → 私人 thread → 合法 H3 提交：projects 行数不变，task scope=私人 scope 且 projectId=''", async () => {
    const projectsBefore = db.select().from(projects).all().length;
    expect(projectsBefore).toBe(2);

    const threadId = await createThreadViaApi({ kind: "private" });
    const submitted = await submitViaApi(threadId, "req-e2e-private-1", videoRecipe());
    expect(submitted.reused).toBe(false);
    expect(submitted.chosenProfile).toMatchObject({
      providerId: "comfyui",
      modelName: COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    });

    // 私人零项目创建：projects 表行数不变。
    expect(db.select().from(projects).all().length).toBe(projectsBefore);
    // 恰好一条 creation_generation task，scope_id=私人 scope、projectId="" 哨兵。
    const rows = taskRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: submitted.taskId,
      type: "creation_generation",
      scopeId: privateScopeId(),
      projectId: "",
      relatedObject: { kind: "generation_request", id: submitted.requestId },
    });
    const requestRow = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, submitted.requestId))
      .get();
    expect(requestRow).toMatchObject({ scopeId: privateScopeId(), threadId, state: "accepted" });

    // requestId 重放：reused=true，tasks 不增。
    const replay = await submitViaApi(threadId, "req-e2e-private-1", videoRecipe());
    expect(replay.reused).toBe(true);
    expect(replay.taskId).toBe(submitted.taskId);
    expect(replay.requestId).toBe(submitted.requestId);
    expect(taskRows()).toHaveLength(1);
    expect(db.select().from(generationRequests).all()).toHaveLength(1);
  });

  it("同 requestId 异 recipe → 409 idempotency_conflict，任务与请求都不增", async () => {
    const threadId = await createThreadViaApi({ kind: "private" });
    await submitViaApi(threadId, "req-e2e-conflict", videoRecipe());
    const conflict = await postGeneration({
      threadId,
      recipe: videoRecipe({ prompt: "完全不同的画面内容" }),
      requestId: "req-e2e-conflict",
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "idempotency_conflict" });
    expect(taskRows()).toHaveLength(1);
    expect(db.select().from(generationRequests).all()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. 刷新恢复语义：SSE 是事件表投影，Last-Event-ID 无损续传
// ---------------------------------------------------------------------------

/**
 * worker 等价的真实状态推进（与 scopeTaskSubmission.test.ts 相同的命令路径）：
 * accepted → dispatching → queued → running → candidate → completed(attempt)
 * → completed(request settle)。route 层不触网，provider 派发由 T041 与
 * scopeTaskSubmission 的 fake fetch 覆盖。
 */
function driveRequestToSucceeded(requestId: string, attemptId: string): void {
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: "creation/usr_1/stream-output.mp4",
    sha256: "sha-stream-output",
    byteLength: 4096,
    mediaKind: "video",
    mediaType: "video/mp4",
  });
  for (const transition of [
    { state: "dispatching" } as const,
    { state: "accepted", remoteJobId: "remote-e2e-1" } as const,
    { state: "polling" } as const,
  ]) {
    const step = transitionGenerationAttempt(db, attemptId, transition);
    if (!step.ok) throw new Error(`attempt transition failed: ${step.kind}`);
  }
  const completed = completeGenerationOutput(db, {
    requestId,
    attemptId,
    ordinal: 0,
    mediaVersionId: version.id,
    hasNativeAudio: true,
  });
  if (!completed.ok) throw new Error(`output complete failed: ${completed.kind}`);
  const settled = transitionGenerationAttempt(db, attemptId, { state: "succeeded" });
  if (!settled.ok) throw new Error(`attempt settle failed: ${settled.kind}`);
  settleGenerationRequestOutputs(db, requestId);
}

describe("刷新恢复语义（C-006/D-025）", () => {
  it("Last-Event-ID=0 重放 accepted/queued 序列并在终态关闭；Last-Event-ID 续传不重复", async () => {
    const threadId = await createThreadViaApi({ kind: "private" });
    const submitted = await submitViaApi(threadId, "req-e2e-stream", videoRecipe());
    driveRequestToSucceeded(submitted.requestId, submitted.attemptId);

    // 全量重放：canonical 事件序列 + 终态关闭。
    const full = await getStream(submitted.requestId, 0);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toContain("text/event-stream");
    const fullBody = await full.text();
    const events = sseEvents(fullBody);
    expect(events.map((event) => event.event)).toEqual([
      "accepted",
      "dispatching",
      "queued",
      "running",
      "candidate",
      "completed",
      "completed",
    ]);
    expect(events.map((event) => event.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // 终态关闭：最后一帧是 request settle 的 completed 数据，其后无心跳。
    expect(fullBody.trimEnd().endsWith('data: {"succeeded":1,"failed":0,"total":1}')).toBe(true);

    // 断线续传：Last-Event-ID=2 严格续传，accepted/dispatching 不再出现。
    const resumed = await getStream(submitted.requestId, 2);
    const resumedBody = await resumed.text();
    const resumedEvents = sseEvents(resumedBody);
    expect(resumedEvents.map((event) => event.event)).toEqual([
      "queued",
      "running",
      "candidate",
      "completed",
      "completed",
    ]);
    expect(resumedBody).not.toContain("event: accepted");

    // 终态后 reconnect 仍然只回放既有事件（SSE 不是恢复真相，事件表才是）。
    const reconnect = await getStream(submitted.requestId, 0);
    expect((await reconnect.text()).includes("event: accepted")).toBe(true);
  });

  it("非终态流不自关：owner 收到 200 SSE 后由客户端取消；越权/未登录读 404/401", async () => {
    const threadId = await createThreadViaApi({ kind: "private" });
    const submitted = await submitViaApi(threadId, "req-e2e-stream-acl", videoRecipe());

    // 非终态请求：SSE 保持打开（恢复语义的另一半）——只验证头，取消 body 读取。
    const ownStream = await getStream(submitted.requestId, 0);
    expect(ownStream.status).toBe(200);
    expect(ownStream.headers.get("content-type")).toContain("text/event-stream");
    await ownStream.body?.cancel();

    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreign = await getStream(submitted.requestId, 0);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });

    mocks.currentUserId.mockResolvedValue(null);
    const anonymous = await getStream(submitted.requestId, 0);
    expect(anonymous.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// 3. 引用复用与归档（D-008/D-014/D-023）
// ---------------------------------------------------------------------------

describe("引用复用与项目归档（D-008/D-014/D-023）", () => {
  it("私人资产被新请求引用（frozenHash/sourceScopeId 服务端裁决）→ copy-to-project 零字节复制且幂等", async () => {
    const threadId = await createThreadViaApi({ kind: "private" });
    const asset = seedPrivateAsset("sha-e2e-asset-1");
    const versionCountBefore = db.select().from(mediaAssetVersions).all().length;

    // 新 request 引用私人资产：route 层提交走完整冻结事务。
    const submitted = await submitViaApi(
      threadId,
      "req-e2e-reference",
      referenceRecipe(asset.id, "client-forged-hash"),
    );
    expect(submitted.reused).toBe(false);
    const inputRow = db
      .select()
      .from(generationRequestInputs)
      .where(eq(generationRequestInputs.requestId, submitted.requestId))
      .get();
    expect(inputRow).toMatchObject({ mediaVersionId: asset.id, sourceScopeId: privateScopeId() });
    // frozenHash 来自版本行 sha256，client 伪造值被覆盖。
    expect(inputRow?.frozenHash).toBe(asset.sha256);
    expect(inputRow?.frozenHash).not.toBe("client-forged-hash");

    // 归档到项目：preview 无写入 → confirm 建立 membership 且版本行数不变。
    // 项目 scope 行在真实部署由迁移回填/首次项目选择建立；测试内经同一
    // resolveCreationScope 惰性路径补建（copy-to-project 守卫要求 scope 行在）。
    projectScopeId("prj_1");
    const preview = await copyToProject(asset.id, { targetProjectId: "prj_1" });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      preview: { targetScopeId: string; newMembership: boolean; noByteCopy: boolean };
    };
    expect(previewBody.preview).toMatchObject({
      targetScopeId: projectScopeId("prj_1"),
      newMembership: true,
      noByteCopy: true,
    });
    expect(
      db
        .select()
        .from(mediaAssetMemberships)
        .where(eq(mediaAssetMemberships.mediaVersionId, asset.id))
        .all(),
    ).toHaveLength(1); // 仅私人 membership

    const commit = await copyToProject(asset.id, { targetProjectId: "prj_1", confirm: true });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      commit: { membershipId: string; targetScopeId: string; reused: boolean };
    };
    expect(commitBody.commit).toMatchObject({
      targetScopeId: projectScopeId("prj_1"),
      reused: false,
    });
    // 无字节复制：media_asset_versions 行数不增。
    expect(db.select().from(mediaAssetVersions).all().length).toBe(versionCountBefore);
    const memberships = db
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.mediaVersionId, asset.id))
      .all();
    expect(memberships).toHaveLength(2);
    expect(memberships.map((row) => row.scopeId).sort()).toEqual(
      [privateScopeId(), projectScopeId("prj_1")].sort(),
    );

    // 重复归档：reused=true、membership 不增。
    const replay = await copyToProject(asset.id, { targetProjectId: "prj_1", confirm: true });
    const replayBody = (await replay.json()) as {
      commit: { reused: boolean; membershipId: string };
    };
    expect(replayBody.commit.reused).toBe(true);
    expect(replayBody.commit.membershipId).toBe(commitBody.commit.membershipId);
    expect(
      db
        .select()
        .from(mediaAssetMemberships)
        .where(eq(mediaAssetMemberships.mediaVersionId, asset.id))
        .all(),
    ).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 4. 项目路径：requireProject 真实通过 + 越权 404
// ---------------------------------------------------------------------------

describe("项目提交路径（D-004/D-022）", () => {
  it("usr_1 项目 thread 提交 → task projectId=项目 id；usr_2 同 projectId 全链 404", async () => {
    const threadId = await createThreadViaApi({ kind: "project", projectId: "prj_1" });
    const submitted = await submitViaApi(threadId, "req-e2e-prj-1", videoRecipe());
    const rows = taskRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: submitted.taskId,
      type: "creation_generation",
      scopeId: projectScopeId("prj_1"),
      projectId: "prj_1",
    });

    // usr_2 对同 projectId：thread 创建、提交全部 404（统一 404），不留行。
    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreignThread = await postThread({ scope: { kind: "project", projectId: "prj_1" } });
    expect(foreignThread.status).toBe(404);
    const foreignSubmit = await postGeneration({
      threadId,
      recipe: videoRecipe(),
      requestId: "req-e2e-prj-foreign",
    });
    expect(foreignSubmit.status).toBe(404);
    expect(await foreignSubmit.json()).toEqual({ error: "not_found" });
    expect(taskRows()).toHaveLength(1);
    expect(db.select().from(generationRequests).all()).toHaveLength(1);

    // 已提交项目请求的 stream：owner 200（非终态不自关，取消读取），usr_2 404。
    mocks.currentUserId.mockResolvedValue("usr_1");
    const ownStream = await getStream(submitted.requestId, 0);
    expect(ownStream.status).toBe(200);
    expect(ownStream.headers.get("content-type")).toContain("text/event-stream");
    await ownStream.body?.cancel();
    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreignStream = await getStream(submitted.requestId, 0);
    expect(foreignStream.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// 5. 旧项目任务回归：TaskCenter 注册表仍含全部既有类型
// ---------------------------------------------------------------------------

describe("旧项目任务回归（D-007：同一注册表，无第二队列）", () => {
  it("registerWorkers 覆盖 TaskType 全集且 legacy 类型一个不少", () => {
    const registered = new Map<string, unknown>();
    const recorder = {
      registerWorker: (type: string, worker: unknown) => {
        registered.set(type, worker);
      },
    } as unknown as InstanceType<typeof TaskCenter>;
    registerWorkers(db, recorder);
    expect([...registered.keys()].sort()).toEqual([...TaskType.options].sort());
    expect(registered.has("creation_generation")).toBe(true);
    for (const legacy of [
      "video_generation",
      "video_lipsync",
      "asset_image_generation",
      "image_flow_generation",
      "tts_generation",
      "export",
      "production_operation",
    ] as const) {
      expect(registered.has(legacy)).toBe(true);
    }
  });
});
