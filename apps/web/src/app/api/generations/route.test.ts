import { submitGeneration } from "@/lib/client/creationHomeClient";
import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/generations` 的提交契约测试（任务 T-E05-F03-028，契约 C-005，设计来源 D-002/D-024）。
 *
 * 真实 SQLite（`:memory:`）+ 真实 command + 真实 route，并经打桩的 `serverContext` 注入同一个库上的
 * 真实 `TaskCenter`。用真的任务中心而不是 `vi.fn` 假体，是为了让「一次请求一个任务」的幂等断言
 * 落到真实任务行上，而不是自己证明自己。
 * 与 `creation/threads/route.test.ts` 同一套夹具思路：只打桩 cookie 会话（`next/headers` 的
 * `cookies()` 在 vitest 下没有请求作用域）。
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
  providerConfigs,
  tasks,
  users,
} = await import("@markartland/db");
const db = createDb(":memory:");
const { TaskCenter } = await import("@markartland/tasks");
const taskCenter = new TaskCenter(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db, taskCenter }) }));

const { POST } = await import("./route");
const { createCreationThread, patchCreationThread, resolveCreationScope } = await import(
  "@/lib/server/dataObjects/creationThreadCommands"
);

// 常量名沿用 I2V，取值却是 Config A 的 t2v 图 id：纯文本草稿走这条专用文生视频 workflow。
const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_9dd4d011930123fe";

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
// 注册表现在只指向本地 ComfyUI 连接（2026-09-13 去掉了未配置的云厂商 profile），提交必须有一条
// 真正启用的 `provider_configs` 行，和生产同一口径。`userId: null` 是系统连接，对所有用户可见。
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

// D-004：提交会冻结 comfy workflow 绑定，所以每条 profile 钉住的 workflow id 都得有对应行
// （相当于一个已注册的部署），否则选型解析不出来。
const { COMFYUI_LOCAL_WORKFLOW_IDS } = await import("@markartland/providers");
const { CREATION_GENERATION_PROFILE_REGISTRY } = await import(
  "@/lib/server/creationGenerationRegistry"
);
db.insert((await import("@markartland/db")).comfyApiFiles)
  .values(
    (
      [
        ["image", COMFYUI_LOCAL_WORKFLOW_IDS.image],
        ["video", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v],
        ["video", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v],
        ["video", COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigARef2va],
      ] as const
    ).map(([kind, id], index) => ({
      id,
      name: `flow-${index}`,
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

const GENERATIONS_URL = "http://localhost/api/generations";

/** 只开放断言真正关心的两个字段，其余字段固定为下面这份合法默认值。 */
interface VideoRecipeOverrides {
  audioIntent?: "silent" | "native";
  prompt?: string;
}

/**
 * 造一份默认合法的视频配方；768P + 原生音频只有 MiniMax-H3 族能接，取值理由见
 * `generations/validate/route.test.ts` 的同名夹具。
 *
 * `audioIntent` 改成 `silent` 后，冻结注册表里没有任何合法 profile，但仍会产出
 * `audio_output_unsupported` 这条字段级冲突——422 分支就是靠它触发的。
 */
function videoRecipe(overrides: VideoRecipeOverrides = {}) {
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

/** 以 JSON 体调用真实 route；参数是 `unknown`，好让畸形结构也能直接塞进来。 */
function post(body: unknown) {
  return POST(
    new Request(GENERATIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** 建一个私有创作线程并返回 id；建不出来直接抛，避免用例在空线程 id 上假通过。 */
function createPrivateThread(userId = "usr_1"): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function taskRows() {
  return db.select().from(tasks).all();
}

function requestRows() {
  return db.select().from(generationRequests).all();
}

interface SubmitResponseBody {
  requestId: string;
  attemptId: string;
  taskId: string;
  threadId: string;
  reused: boolean;
  normalizedRecipe: { output: { video: { audioIntent: string } } };
  chosenProfile: { providerId: string; modelName: string } | null;
  resolverTrace: unknown[];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // 按外键顺序清表（`foreign_keys=ON`，restrict 边指向 scopes 与版本行，父表必须最后清）。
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

afterEach(() => vi.unstubAllGlobals());

describe("POST /api/generations", () => {
  it("regression: 图片连接不可用拒绝有反馈且正常连接仍能提交（2026-10-06）", async () => {
    const { COMFYUI_IMAGE_GENERATION_PROFILE } = await import("@markartland/providers");
    const recipe = {
      modality: "image" as const,
      mode: "text" as const,
      prompt: { text: "月光下的城堡" },
      inputs: [],
      output: { image: { count: 1, aspect: "16:9", resolution: "1.5K", format: "png" as const } },
      controls: { promptEnhancement: false },
      selection: {
        policy: "pinned" as const,
        providerId: "comfyui",
        modelName: COMFYUI_IMAGE_GENERATION_PROFILE.modelName,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => POST(new Request(GENERATIONS_URL, init))),
    );
    const input = { threadId: createPrivateThread(), requestId: "req-image-availability", recipe };
    db.update(providerConfigs)
      .set({ enabled: false })
      .where(eq(providerConfigs.id, "pcf_test_comfyui"))
      .run();
    try {
      expect(await submitGeneration(input)).toEqual({
        ok: false,
        failure: { kind: "request_failed", status: 422 },
      });
      expect(taskRows()).toHaveLength(0);
      expect(requestRows()).toHaveLength(0);
    } finally {
      db.update(providerConfigs)
        .set({ enabled: true })
        .where(eq(providerConfigs.id, "pcf_test_comfyui"))
        .run();
    }
    const result = await submitGeneration(input);
    expect(result).toMatchObject({ ok: true, data: { threadId: input.threadId, reused: false } });
    expect(taskRows()).toHaveLength(1);
    expect(requestRows()).toHaveLength(1);
  });

  // route → 真实requestJson → 客户端；复盘：docs/fixlog/2026-10-06-generation-conflict-crash.md。
  it("regression: 真实图片422响应必须转为首页可渲染的字段冲突（2026-10-06）", async () => {
    const { COMFYUI_IMAGE_GENERATION_PROFILE } = await import("@markartland/providers");
    const recipe = {
      modality: "image" as const,
      mode: "text" as const,
      prompt: { text: "月光下的城堡" },
      inputs: [],
      output: {
        image: { count: 1, aspect: "16:9", resolution: "unsupported", format: "png" as const },
      },
      controls: { promptEnhancement: false },
      selection: {
        policy: "pinned" as const,
        providerId: "comfyui",
        modelName: COMFYUI_IMAGE_GENERATION_PROFILE.modelName,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => POST(new Request(GENERATIONS_URL, init))),
    );
    const outcome = await submitGeneration({
      threadId: createPrivateThread(),
      requestId: "req-image-rejection",
      recipe,
    });
    expect(outcome).toMatchObject({
      ok: false,
      failure: { kind: "capability_conflict", conflicts: [{ code: "resolution_unsupported" }] },
    });
    if (outcome.ok || outcome.failure.kind !== "capability_conflict")
      throw new Error("wrong branch");
    expect([...outcome.failure.conflicts]).toHaveLength(1);
    expect(taskRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
  });
  it("freezes a private submission and enqueues exactly one task with the private scope projection", async () => {
    const threadId = createPrivateThread();
    const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
    if (!scope.ok) throw new Error("private scope setup failed");

    const response = await post({ threadId, recipe: videoRecipe(), requestId: "req-web-1" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as SubmitResponseBody;
    expect(body.reused).toBe(false);
    expect(body.threadId).toBe(threadId);
    expect(body.chosenProfile).toMatchObject({
      providerId: "comfyui",
      modelName: COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    });
    expect(body.normalizedRecipe.output.video.audioIntent).toBe("native");
    expect(Array.isArray(body.resolverTrace)).toBe(true);

    const rows = taskRows();
    expect(rows).toHaveLength(1);
    const task = rows[0]!;
    expect(task.id).toBe(body.taskId);
    expect(task.type).toBe("creation_generation");
    expect(task.payload).toEqual({ requestId: body.requestId, attemptId: body.attemptId });
    expect(task.relatedObject).toEqual({ kind: "generation_request", id: body.requestId });
    expect(task.maxRetries).toBe(0); // D-025：重试等于新建 attempt 行，由 API 负责
    // 作用域以事实为准（D-022）：任务行带线程的私有 scope id，`projectId` 是空串哨兵值，
    // 永远不会是客户端指定的项目。
    expect(task.scopeId).toBe(scope.value.id);
    expect(task.projectId).toBe("");
    expect(requestRows()).toHaveLength(1);
  });

  it("replays the same requestId as reused=true and never enqueues a second task", async () => {
    const threadId = createPrivateThread();
    const requestBody = { threadId, recipe: videoRecipe(), requestId: "req-web-double" };

    const first = await post(requestBody);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as SubmitResponseBody;

    const second = await post(requestBody);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as SubmitResponseBody;
    expect(secondBody.reused).toBe(true);
    expect(secondBody.requestId).toBe(firstBody.requestId);
    expect(secondBody.attemptId).toBe(firstBody.attemptId);
    expect(secondBody.taskId).toBe(firstBody.taskId);
    expect(taskRows()).toHaveLength(1);
  });

  it("returns the original task even after it reached a terminal state", async () => {
    const threadId = createPrivateThread();
    const requestBody = { threadId, recipe: videoRecipe(), requestId: "req-web-terminal" };
    const first = await post(requestBody);
    const firstBody = (await first.json()) as SubmitResponseBody;
    db.update(tasks)
      .set({ state: "succeeded", endTime: 1 })
      .where(eq(tasks.id, firstBody.taskId))
      .run();

    // `createOrReuseActive` 只匹配 pending/running 行；这里靠不限状态的回查，
    // 让终态请求的重放不会又排队一次要花钱的任务。
    const replay = await post(requestBody);
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as SubmitResponseBody;
    expect(replayBody.reused).toBe(true);
    expect(replayBody.taskId).toBe(firstBody.taskId);
    expect(taskRows()).toHaveLength(1);
  });

  it("rejects the same requestId with different content as 409 and keeps one task", async () => {
    const threadId = createPrivateThread();
    const first = await post({
      threadId,
      recipe: videoRecipe(),
      requestId: "req-web-conflict",
    });
    expect(first.status).toBe(200);

    // 同一个 requestId 配不同配方内容：不能当重放复用，回 409 且不新建任何行。
    const conflict = await post({
      threadId,
      recipe: videoRecipe({ prompt: "完全不同的画面内容" }),
      requestId: "req-web-conflict",
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "idempotency_conflict" });
    expect(taskRows()).toHaveLength(1);
    expect(requestRows()).toHaveLength(1);
  });

  it("maps an H3-silent recipe to 422 capability_conflict with audio_output_unsupported and persists nothing", async () => {
    const threadId = createPrivateThread();
    const response = await post({
      threadId,
      recipe: videoRecipe({ audioIntent: "silent" }),
      requestId: "req-web-silent",
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      error: string;
      conflicts: {
        ok: false;
        conflicts: { profileRef: string; conflicts: { code: string }[] }[];
      };
    };
    expect(body.error).toBe("capability_conflict");
    // 解析器的失败形状原样转发：冻结注册表里每条 profile 都有一条明细，全部被拒。
    // 长度必须等于目录 profile 数（2026-09 扩容后 9；写死数字会随目录演进假红）。
    expect(body.conflicts.ok).toBe(false);
    expect(body.conflicts.conflicts).toHaveLength(CREATION_GENERATION_PROFILE_REGISTRY.length);
    const codes = body.conflicts.conflicts.flatMap((entry) =>
      entry.conflicts.map((conflict) => conflict.code),
    );
    expect(codes).toContain("audio_output_unsupported");
    expect(taskRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
  });

  it("reads a foreign thread as not found and persists nothing", async () => {
    const threadId = createPrivateThread(); // 属于 usr_1，下面把当前用户换成 usr_2
    mocks.currentUserId.mockResolvedValue("usr_2");

    const response = await post({
      threadId,
      recipe: videoRecipe(),
      requestId: "req-web-foreign",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(taskRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
  });

  it("reads a soft-deleted thread as not found", async () => {
    const threadId = createPrivateThread();
    // 归档是软删：行还在，但对提交不可见，因此与「不存在」同样回 404。
    expect(patchCreationThread(db, "usr_1", threadId, { archive: true }).ok).toBe(true);

    const response = await post({
      threadId,
      recipe: videoRecipe(),
      requestId: "req-web-deleted",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("rejects forged ownership fields with invalid_input (strict body)", async () => {
    // `userId`/`projectId`/`scopeId` 都由服务端从线程与登录态推导，body schema 是 strict，
    // 三个字段逐个塞进来都必须被 `Unrecognized key` 挡回。
    const threadId = createPrivateThread();
    for (const forged of [
      { threadId, recipe: videoRecipe(), requestId: "r1", userId: "usr_2" },
      { threadId, recipe: videoRecipe(), requestId: "r2", projectId: "prj_1" },
      { threadId, recipe: videoRecipe(), requestId: "r3", scopeId: "scs_forge" },
    ]) {
      const response = await post(forged);
      expect(response.status).toBe(400);
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }
    expect(taskRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await post({ threadId: "thr_x", recipe: videoRecipe(), requestId: "r" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});
