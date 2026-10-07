import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/generations/derive` 的路由级契约测试（任务 T-E04-F05-019，设计来源 D-011）与 D-002 派生闭环。
 *
 * 真实 SQLite（`:memory:`）+ 真实 command + 真实 route + 真实 `TaskCenter`；只打桩 cookie 会话，
 * 因为 `next/headers` 的 `cookies()` 在 vitest 下没有请求作用域。
 * D-002（2026-09-21）：派生必须真的入队——variant/extend/regenerate 与普通提交共用同一个持久化
 * 提交 owner（每个派生请求恰好一条 `creation_generation` 任务）；派生配方带真实操作语义
 * （provider 能力支持时把源媒体作为冻结输入）；不支持的操作带解释拒绝且零新行；`clientRequestId`
 * 是幂等键，任务丢失后重放会把入队补回来，而不是重新执行一遍。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  createDb,
  runMigrations,
  comfyApiFiles,
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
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
const { createCreationThread, resolveCreationScope } = await import(
  "@/lib/server/dataObjects/creationThreadCommands"
);
const { createGenerationRequest, listGenerationRequestsForThread } = await import(
  "@/lib/server/dataObjects/generationRequestCommands"
);
const { completeGenerationOutput, ensureScopeMembership, materializeMediaVersion } = await import(
  "@/lib/server/dataObjects/mediaVersionCommands"
);
const { runCreationGeneration } = await import("@/lib/server/workers");
// 源请求夹具用完整注册表（与生产提交路由同一份）：configA 文生图已从新任务目录下线，
// 但这里模拟的正是它退役前冻结的旧请求。
const { CREATION_GENERATION_PROFILE_REGISTRY } = await import(
  "@/lib/server/creationGenerationRegistry"
);
const { COMFYUI_LOCAL_WORKFLOW_IDS } = await import("@markartland/providers");

const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-i2v:cwf_mty9pwrasxnp71d1";

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();

// 注册表要求有一条真正启用的 `provider_configs` 行，和生产同一口径（`userId: null` 是系统连接）。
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

// worker 段经本地 ComfyUI 传输派发，它会按 attempt 的 modelName 找 `comfy_api_files` 行读图，
// 所以这些 id 必须与 `COMFYUI_LOCAL_WORKFLOW_IDS` 对得上，图内容只需结构合法。
const IMAGE_WORKFLOW_JSON = JSON.stringify({
  "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
});
const VIDEO_WORKFLOW_JSON = JSON.stringify({
  "10": {
    class_type: "LoadImage",
    inputs: { image: "placeholder.png" },
    _meta: { title: "Load Image" },
  },
  "14": {
    class_type: "CLIPTextEncode",
    inputs: { text: "old prompt", clip: ["8", 0] },
    _meta: { title: "CLIP Text Encode (positive)" },
  },
  "110": {
    class_type: "SaveVideo",
    inputs: { filename_prefix: "OUT", video: ["72", 0] },
    _meta: { title: "Save Video" },
  },
});
db.insert(comfyApiFiles)
  .values([
    {
      id: COMFYUI_LOCAL_WORKFLOW_IDS.image,
      name: "image",
      kind: "image",
      json: IMAGE_WORKFLOW_JSON,
      status: "ready",
      createdAt: 1,
    },
    {
      id: COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v,
      name: "h3-i2v",
      kind: "video",
      json: VIDEO_WORKFLOW_JSON,
      status: "ready",
      createdAt: 2,
    },
    {
      id: COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v,
      name: "h3-t2v",
      kind: "video",
      json: VIDEO_WORKFLOW_JSON,
      status: "ready",
      createdAt: 4,
    },
    {
      id: COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigARef2va,
      name: "h3-ref2va",
      kind: "video",
      json: VIDEO_WORKFLOW_JSON,
      status: "ready",
      createdAt: 3,
    },
  ])
  .run();

const DERIVE_URL = "http://localhost/api/generations/derive";

// ── 隔离的数据根 ───────────────────────────────────────────────────────────────
// worker 会从磁盘物化 provider 载荷，所以每个用例换一个临时目录，`afterEach` 删掉。

let dataDir = "";
let versionSeq = 0;

function writeSourceFile(relRef: string, bytes: Buffer): string {
  const absolute = join(dataDir, ...relRef.split("/"));
  mkdirSync(absolute.replace(/[/\\][^/\\]+$/, ""), { recursive: true });
  writeFileSync(absolute, bytes);
  return absolute;
}

function videoRecipe(overrides: { seed?: number } = {}) {
  return {
    modality: "video" as const,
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
    controls: {
      promptEnhancement: false,
      ...(overrides.seed === undefined ? {} : { seed: overrides.seed }),
    },
    selection: { policy: "auto" },
  };
}

function imageRecipe() {
  return {
    modality: "image" as const,
    mode: "text",
    prompt: { text: "A scenic landscape" },
    inputs: [],
    output: { image: { count: 1, aspect: "16:9", resolution: "2K", format: "png" } },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  };
}

function post(body: unknown) {
  return POST(
    new Request(DERIVE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * 在隔离数据根里落一份真实图片字节，并物化成媒体版本、挂进私有作用域。
 *
 * `sha256` 由调用方给，是为了让「冻结哈希必须来自真实版本、不能采信客户端伪造值」这类断言
 * 有可区分的字面量可比。`versionSeq` 递增只为生成互不相同的 `dataRef`。
 */
function seedImageVersion(sha256: string) {
  versionSeq += 1;
  const relRef = `creation/usr_1/derive-src-${versionSeq}.png`;
  writeSourceFile(relRef, Buffer.from(`png-bytes-${versionSeq}`));
  const version = materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: relRef,
    sha256,
    byteLength: 64 + versionSeq,
    mediaKind: "image",
    mediaType: "image/png",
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
  return version;
}

/**
 * 造一个「已就绪候选」：私有线程 + 源请求，并把它的第 0 个输出落到真实媒体版本上，
 * 形状与时间线渲染出来的候选一致。返回源请求 id。
 */
function createReadyCandidate(recipe: { modality: "video" | "image" }, versionId: string): string {
  const threadId = createPrivateThread();
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId,
    // 时间戳 + 随机数只为让每个用例的源请求带上不同幂等键，断言不依赖这两个值。
    clientRequestId: `derive-src-${Date.now()}-${Math.random()}`,
    recipe,
    capabilityProfiles: CREATION_GENERATION_PROFILE_REGISTRY,
    availability: [{ providerId: "comfyui", state: "connected" }],
  });
  if (!outcome.ok) throw new Error(`source setup failed: ${JSON.stringify(outcome)}`);
  const completed = completeGenerationOutput(db, {
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    ordinal: 0,
    mediaVersionId: versionId,
    hasNativeAudio: recipe.modality === "video",
  });
  if (!completed.ok) throw new Error(`output complete failed: ${completed.kind}`);
  return outcome.requestId;
}

function createPrivateThread(userId = "usr_1"): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function createPlaceholderCandidate(): string {
  const threadId = createPrivateThread();
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId,
    clientRequestId: `derive-src-${Date.now()}-${Math.random()}`,
    recipe: imageRecipe(),
    capabilityProfiles: CREATION_GENERATION_PROFILE_REGISTRY,
    availability: [{ providerId: "comfyui", state: "connected" }],
  });
  if (!outcome.ok) throw new Error("source setup failed");
  const output = db
    .select({ id: generationRequestOutputs.id })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.requestId, outcome.requestId))
    .get();
  if (!output) throw new Error("no output found for source request");
  return output.id;
}

function requestRows() {
  return db.select().from(generationRequests).all();
}

function outputRows() {
  return db.select().from(generationRequestOutputs).all();
}

function attemptRows() {
  return db.select().from(generationAttempts).all();
}

function taskRows() {
  return db.select().from(tasks).all();
}

/**
 * 假的本地 ComfyUI 传输：覆盖 `/upload/image`、`/prompt`、`/history/<id>` 与 `/view?` 四条出线路。
 * 返回捕获到的上传名与 prompt 体，供断言「参考图真的进了 provider 载荷」。撞上其它 URL 直接抛，
 * 免得测试悄悄发起真实网络请求。
 */
function fakeComfy() {
  const uploads: string[] = [];
  const prompts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload/image")) {
        const form = init?.body;
        if (form && typeof form === "object" && "get" in form) {
          uploads.push(String((form as FormData).get("image")));
        }
        return Response.json({ name: "uploaded.png" });
      }
      if (url.endsWith("/prompt")) {
        prompts.push(init?.body);
        return Response.json({ prompt_id: "prompt-1" });
      }
      if (url.endsWith("/history/prompt-1")) {
        return Response.json({
          "prompt-1": {
            status: { status_str: "success" },
            outputs: {
              "2": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
              "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
            },
          },
        });
      }
      if (url.includes("/view?")) {
        return new Response(Buffer.from("generated-bytes"), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw new Error(`unexpected outbound call: ${url}`);
    }),
  );
  return { uploads, prompts };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  dataDir = mkdtempSync(join(tmpdir(), "derive-d002-"));
  process.env.MARKARTLAND_DATA_DIR = dataDir;
  // 按外键顺序清表（`foreign_keys=ON`，父表最后清）。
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

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MARKARTLAND_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("POST /api/generations/derive", () => {
  it("creates a variant derivation from a source candidate", async () => {
    const candidateId = createPlaceholderCandidate();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      requestId: string;
      attemptId: string;
      threadId: string;
      operation: string;
    };
    expect(body.requestId).toMatch(/^greq_/);
    expect(body.attemptId).toMatch(/^gat_/);
    expect(body.threadId).toMatch(/^thr_/);
    expect(body.operation).toBe("variant");

    // 血缘字段必须落到派生行上：父请求 id、源候选 id 与操作类型。
    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derived).toBeDefined();
    expect(derived?.parentRequestId).toBeDefined();
    expect(derived?.sourceCandidateId).toBe(candidateId);
    expect(derived?.operation).toBe("variant");

    // 源请求与派生请求各留一行，派生不会覆盖源。
    expect(requestRows()).toHaveLength(2);
  });

  it("creates a regenerate derivation", async () => {
    const candidateId = createPlaceholderCandidate();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "regenerate",
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      requestId: string;
      attemptId: string;
      threadId: string;
      operation: string;
    };
    expect(body.operation).toBe("regenerate");

    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derived?.operation).toBe("regenerate");
  });

  it("creates a derivation in the same thread as the source", async () => {
    const candidateId = createPlaceholderCandidate();

    // 先顺着候选 → 输出 → 源请求查到源线程，用来对比派生落在哪个线程。
    const sourceOutput = db
      .select({ requestId: generationRequestOutputs.requestId })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.id, candidateId))
      .get();
    const sourceRequest = db
      .select({ threadId: generationRequests.threadId })
      .from(generationRequests)
      .where(eq(generationRequests.id, sourceOutput!.requestId))
      .get();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
    });
    const body = (await response.json()) as { threadId: string };

    // 派生请求必须回到源线程，不能新开一条线程。
    expect(body.threadId).toBe(sourceRequest!.threadId);
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await post({
      sourceCandidateId: "gout_missing",
      operation: "variant",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("returns 400 when sourceCandidateId is missing", async () => {
    const response = await post({ operation: "variant" });
    expect(response.status).toBe(400);
    expectInvalidInputDto(await response.json(), ["sourceCandidateId"]);
  });

  it("returns 400 when operation is missing", async () => {
    const response = await post({ sourceCandidateId: "gout_1" });
    expect(response.status).toBe(400);
    expectInvalidInputDto(await response.json(), ["operation"]);
  });

  it("returns 400 for invalid operation", async () => {
    const response = await post({
      sourceCandidateId: "gout_1",
      operation: "nonexistent",
    });
    expect(response.status).toBe(400);
  });

  it("returns 404 when source candidate is not found", async () => {
    const response = await post({
      sourceCandidateId: "gout_missing",
      operation: "variant",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "source_not_found" });
  });

  it("rejects forged ownership fields with invalid_input (strict body)", async () => {
    for (const forged of [
      {
        sourceCandidateId: "gout_1",
        operation: "variant",
        userId: "usr_2",
      },
      {
        sourceCandidateId: "gout_1",
        operation: "variant",
        projectId: "prj_1",
      },
    ]) {
      const response = await post(forged);
      expect(response.status).toBe(400);
      expectInvalidInputDto(await response.json(), ["Unrecognized key"]);
    }
  });
});

// ── D-002 派生闭环 ─────────────────────────────────────────────────────────────
// 下面这组用例把 route、TaskCenter、worker 与时间线读模型串起来跑，证明派生真的入队并执行。

describe("D-002 派生闭环（真实 SQLite→route→TaskCenter→worker→timeline）", () => {
  it("ready 图片候选的 variant：恰好一条任务，清 seed 重新采样并经真实 worker 跑到 timeline", async () => {
    const version = seedImageVersion("sha-derive-src-1");
    const sourceRequestId = createReadyCandidate(imageRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-variant-1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      requestId: string;
      attemptId: string;
      taskId: string;
      reused: boolean;
    };
    expect(body.reused).toBe(false);

    // 恰好一条 creation_generation 任务，绑定新 request/attempt。
    const rows = taskRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: body.taskId,
      type: "creation_generation",
      relatedObject: { kind: "generation_request", id: body.requestId },
      payload: { requestId: body.requestId, attemptId: body.attemptId },
    });

    // 派生配方执行真实重采样语义：本地 image profile 只有 text 模式可执行
    // （image 模态 schema 禁止 first_frame），seed 清除后由提交重新冻结。
    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    const derivedRecipe = derived?.recipe as { mode: string; controls: { seed?: number } };
    expect(derivedRecipe.mode).toBe("text");
    // D-005 交互：提交 owner 对未指定 seed 生成并冻结新种子（重新采样）。
    expect(typeof derivedRecipe.controls.seed).toBe("number");

    // 全链：真实 worker + fake Comfy 跑通 → request succeeded → timeline 可读。
    const fake = fakeComfy();
    await runCreationGeneration(db, rows[0]!);
    expect(fake.prompts.length).toBe(1);
    const derivedAfter = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derivedAfter?.state).toBe("succeeded");

    // timeline 读取模型展示派生候选（血缘 operation + ready 输出）。
    const threadId = derivedAfter!.threadId;
    const timeline = listGenerationRequestsForThread(db, "usr_1", threadId);
    expect(timeline.ok).toBe(true);
    if (timeline.ok) {
      const view = timeline.page.items.find((item) => item.id === body.requestId);
      expect(view).toBeDefined();
      expect(view?.operation).toBe("variant");
      expect(view?.outputs[0]?.state).toBe("ready");
      expect(view?.outputs[0]?.mediaVersionId).toBeTruthy();
    }
  });

  it("reference 模式视频源的 variant：保留的参考输入被冻结并真实进入 provider payload", async () => {
    const referenceVersion = seedImageVersion("sha-derive-ref-media");
    const referenceRecipe = {
      modality: "video" as const,
      mode: "reference",
      prompt: { text: "把参考画面合成为一段连续镜头" },
      inputs: [
        {
          mediaVersionId: referenceVersion.id,
          role: "reference_image",
          ordinal: 0,
          frozenHash: "client-forged",
        },
      ],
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
      controls: { promptEnhancement: false, seed: 99 },
      selection: { policy: "auto" },
    };
    const sourceRequestId = createReadyCandidate(referenceRecipe, referenceVersion.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-refvar-1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { requestId: string; taskId: string };

    // 派生配方保留 reference 输入并清除 seed。
    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    const derivedRecipe = derived?.recipe as {
      mode: string;
      controls: { seed?: number };
      inputs: Array<{ mediaVersionId: string; role: string }>;
    };
    expect(derivedRecipe.mode).toBe("reference");
    // D-005 交互：源 seed 99 已清除，提交 owner 冻结了不同的新种子。
    expect(derivedRecipe.controls.seed).toBeDefined();
    expect(derivedRecipe.controls.seed).not.toBe(99);
    expect(derivedRecipe.inputs).toHaveLength(1);
    expect(derivedRecipe.inputs[0]).toMatchObject({
      mediaVersionId: referenceVersion.id,
      role: "reference_image",
    });

    // 冻结输入行 + 全链 worker：fake Comfy 捕获到参考图上传（媒体进 payload）。
    const inputRow = db
      .select()
      .from(generationRequestInputs)
      .where(eq(generationRequestInputs.requestId, body.requestId))
      .get();
    expect(inputRow).toMatchObject({ mediaVersionId: referenceVersion.id });
    expect(inputRow?.frozenHash).toBe(referenceVersion.sha256);
    expect(inputRow?.frozenHash).not.toBe("client-forged");

    const fake = fakeComfy();
    await runCreationGeneration(db, taskRows()[0]!);
    expect(fake.uploads.length).toBeGreaterThanOrEqual(1);
    const derivedAfter = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derivedAfter?.state).toBe("succeeded");
  });

  it("视频候选的 regenerate：清 seed 重新采样，恰好一条任务；重放同 clientRequestId 不重复执行", async () => {
    const version = seedImageVersion("sha-derive-regen-src");
    const sourceRequestId = createReadyCandidate(videoRecipe({ seed: 424242 }), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "regenerate",
      clientRequestId: "dpr-regen-1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { requestId: string; taskId: string; reused: boolean };

    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    const derivedRecipe = derived?.recipe as { mode: string; controls: { seed?: number } };
    // 重新生成 = 同配方重新采样：mode 保留，源 seed 已清除并由提交重新冻结。
    expect(derivedRecipe.mode).toBe("text");
    expect(derivedRecipe.controls.seed).toBeDefined();
    expect(derivedRecipe.controls.seed).not.toBe(424242);
    expect(derived?.operation).toBe("regenerate");
    expect(taskRows()).toHaveLength(1);

    // 同 clientRequestId 重放：同一 request、任务不增、reused=true。
    const replay = await post({
      sourceCandidateId: candidateId,
      operation: "regenerate",
      clientRequestId: "dpr-regen-1",
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      requestId: string;
      reused: boolean;
      taskId: string;
    };
    expect(replayBody.reused).toBe(true);
    expect(replayBody.requestId).toBe(body.requestId);
    expect(replayBody.taskId).toBe(body.taskId);
    expect(taskRows()).toHaveLength(1);
    expect(requestRows()).toHaveLength(2);
  });

  it("同 clientRequestId 不同内容 → 409 idempotency_conflict，无新行", async () => {
    const version = seedImageVersion("sha-derive-conflict");
    const sourceRequestId = createReadyCandidate(imageRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const first = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-conflict-1",
    });
    expect(first.status).toBe(200);

    const conflict = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-conflict-1",
      recipeOverrides: { prompt: { text: "完全不同的画面" } },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "idempotency_conflict" });
    expect(requestRows()).toHaveLength(2);
    expect(taskRows()).toHaveLength(1);
  });

  it("冻结后入队前中断：重放同一 clientRequestId 补齐恰好一条任务，不重复执行", async () => {
    const version = seedImageVersion("sha-derive-crash");
    const sourceRequestId = createReadyCandidate(imageRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const first = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-crash-1",
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { requestId: string };
    // 模拟"request 事务已提交、任务创建前进程中断"：任务行丢失。
    db.delete(tasks).run();
    expect(taskRows()).toHaveLength(0);

    const replay = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-crash-1",
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { requestId: string; reused: boolean };
    expect(replayBody.reused).toBe(true);
    expect(replayBody.requestId).toBe(firstBody.requestId);
    const rows = taskRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "creation_generation",
      relatedObject: { kind: "generation_request", id: firstBody.requestId },
    });
    expect(attemptRows()).toHaveLength(2); // source + derived，无第二次 attempt
  });

  it("extend 不被本地工作流能力支持：解释性拒绝且零新行（不冒充普通生成）", async () => {
    const version = seedImageVersion("sha-derive-extend");
    const sourceRequestId = createReadyCandidate(videoRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "extend",
      clientRequestId: "dpr-extend-1",
    });
    expect(response.status).toBe(422);
    const failure = (await response.json()) as {
      error: string;
      conflicts?: {
        conflicts: Array<{ profileRef: string; conflicts: Array<{ code: string }> }>;
        trace?: unknown;
      };
    };
    expect(failure.error).toBe("capability_conflict");
    // 路由原样转发解析器的失败形状：`{profileRef, conflicts}` 明细挂在 `conflicts.conflicts` 上。
    const codes =
      failure.conflicts?.conflicts?.flatMap((entry) => entry.conflicts.map((c) => c.code)) ?? [];
    expect(codes).toContain("mode_unsupported");
    // 无任何新行：request/attempt/output/task 全部不增。
    expect(requestRows()).toHaveLength(1);
    expect(attemptRows()).toHaveLength(1);
    expect(outputRows()).toHaveLength(1);
    expect(taskRows()).toHaveLength(0);
  });

  it("跨用户派生：404 且无副作用", async () => {
    const version = seedImageVersion("sha-derive-cross");
    const sourceRequestId = createReadyCandidate(imageRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    mocks.currentUserId.mockResolvedValue("usr_2");
    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-foreign-1",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(requestRows()).toHaveLength(1);
    expect(taskRows()).toHaveLength(0);
  });

  it("已删除源 thread：404 且无副作用", async () => {
    const version = seedImageVersion("sha-derive-deleted");
    const sourceRequestId = createReadyCandidate(imageRecipe(), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    db.update(creationThreads)
      .set({ deletedAt: Date.now() })
      .where(sql`id = (select thread_id from generation_requests where id = ${sourceRequestId})`)
      .run();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-deleted-1",
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(requestRows()).toHaveLength(1);
    expect(taskRows()).toHaveLength(0);
  });

  it("视频候选的 variant：mode 保留 + 清 seed 重新采样，恰好一条任务", async () => {
    const version = seedImageVersion("sha-derive-vidvar");
    const sourceRequestId = createReadyCandidate(videoRecipe({ seed: 7 }), version.id);
    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, sourceRequestId))
      .get()!.id;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-vidvar-1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { requestId: string };
    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    const derivedRecipe = derived?.recipe as { mode: string; controls: { seed?: number } };
    expect(derivedRecipe.mode).toBe("text");
    // D-005 交互：源 seed 7 已清除，提交 owner 冻结了不同的新种子。
    expect(derivedRecipe.controls.seed).toBeDefined();
    expect(derivedRecipe.controls.seed).not.toBe(7);
    expect(taskRows()).toHaveLength(1);
    // 旧的派生配方不携带源媒体输入（本地能力不支持 video 引用），但血缘保留。
    const inputs = db
      .select()
      .from(generationRequestInputs)
      .where(eq(generationRequestInputs.requestId, body.requestId))
      .all();
    expect(inputs).toHaveLength(0);
  });

  it("未物化候选的 variant：重采样语义不依赖源媒体版本，照常入队", async () => {
    const candidateId = createPlaceholderCandidate();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
      clientRequestId: "dpr-unmaterialized-1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { requestId: string; taskId: string };
    expect(taskRows()).toHaveLength(1);
    expect(taskRows()[0]).toMatchObject({
      type: "creation_generation",
      relatedObject: { kind: "generation_request", id: body.requestId },
    });
    const inputs = db
      .select()
      .from(generationRequestInputs)
      .where(eq(generationRequestInputs.requestId, body.requestId))
      .all();
    expect(inputs).toHaveLength(0);
  });
});
