/**
 * 创作任务提交与执行的回归守卫，覆盖 docs/fixlog/2026-09-21-eight-fixes.md 记录的缺陷。
 *
 * 守护的契约：
 *   1. 任务行的 scope 投影：私有 scope 的任务 `projectId` 写空串哨兵，项目 scope 与项目 id 对齐；
 *   2. `creation_generation` worker 全链路：提交 → 轮询 → 落媒体版本 → 结算，含事件顺序；
 *   3. 取消竞态：取消后到达的远端结果落成 late result，请求与 attempt 不复活；
 *   4. D-005 显式生成参数真正生效：seed 冻结后重放同值、`fps` 两分支、增强开关在提交前拒绝。
 *
 * 断言全是运行时断言（真实 sqlite + 替换掉的 `fetch`），不扫源码文本，所以不限制被覆盖
 * 源文件的注释措辞。数据库用内存库，媒体落盘到每个用例自建的临时 Data Root。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  comfyApiFiles,
  createDb,
  generationAttempts,
  generationRequestOutputs,
  generationRequests,
  materializeForProvider,
  mediaAssetVersions,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  COMFYUI_LOCAL_WORKFLOW_IDS,
  MINIMAX_GENERATION_PROFILES,
  SEEDANCE_GENERATION_PROFILES,
} from "@markartland/providers";
import { TaskType } from "@markartland/shared";
import { TaskCenter, type TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCreationThread, resolveCreationScope } from "../dataObjects/creationThreadCommands";
import {
  createGenerationRequest,
  listGenerationEvents,
} from "../dataObjects/generationRequestCommands";
import { creationGenerationTaskInput } from "../taskSubmission";
import { applyTaskTerminalEffects } from "../taskTerminalEffects";
import { registerWorkers, runCreationGeneration } from "../workers";

// lib/server/__tests__ → server → lib → src → web → apps → 仓库根：6 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../packages/db/drizzle", import.meta.url),
);

/** 固定时间戳（2023-11-14 UTC），避免用例依赖真实时钟。 */
const T0 = 1_700_000_000_000;
/** 假媒体地址；`fetch` 被替换后只在这个地址上返回字节。 */
const MEDIA_URL = "https://media.test/clip-1.mp4";
/** 任意 7 字节内容（不是合法 mp4），只为让 sha256 与 byteLength 有确定值。 */
const VIDEO_BYTES = new Uint8Array([0x66, 0x6b, 0x70, 0x34, 0x30, 0x32, 0x32]); // "fkp4022"
const VIDEO_SHA256 = createHash("sha256").update(VIDEO_BYTES).digest("hex");

/** 建一个跑完真实迁移的内存库；每个用例独立，互不串数据。 */
function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

/** 两个用户 + 一个项目：`usr_2` 用来验证跨用户读取不到。 */
function seedUsersAndProject(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 })
    .run();
}

/** 写入一行 provider 配置，`baseUrl` 决定假传输层匹配哪个域名。 */
function seedProviderConfig(db: MarkArtLandDb, providerId: string, baseUrl: string): void {
  db.insert(providerConfigs)
    .values({
      id: `pcfg_${providerId}`,
      providerId,
      userId: null, // 系统层配置：任何 owner 都能解析到
      enabled: true,
      inputValues: { apiKey: "test-key", baseUrl },
      enabledModels: [],
    })
    .run();
}

/** 最小视频 recipe：8 秒、16:9、768P、provider 原生帧率与原生音轨。 */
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

/**
 * Seedance 版本的 recipe：1080p + 静音。
 *
 * 与 `videoRecipe` 的差异只用于覆盖另一家 provider 的提交与轮询路径（`audioIntent` 不同，
 * 落库时 `hasNativeAudio` 也随之不同）。
 */
function seedanceVideoRecipe() {
  const recipe = videoRecipe() as Record<string, unknown>;
  recipe.output = {
    video: {
      durationSec: 8,
      aspect: "16:9",
      resolution: "1080p",
      frameRatePolicy: "provider_native",
      audioIntent: "silent",
      format: "mp4",
    },
  };
  return recipe;
}

interface RequestIds {
  requestId: string;
  attemptId: string;
  threadId: string;
  scopeId: string;
}

/**
 * 在私有 scope 下提交一次生成请求，返回请求 / attempt / 线程 / scope 四个 id。
 *
 * 默认用 MiniMax 的 profile 与 recipe，可用 `overrides` 换成别的 provider（如 Seedance、
 * ComfyUI 本地）。两家 provider 都标成 `connected`，让选择策略能派出候选。
 */
function seedPrivateRequest(
  db: MarkArtLandDb,
  overrides: { recipe?: unknown; profiles?: typeof MINIMAX_GENERATION_PROFILES } = {},
): RequestIds {
  const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
  if (!scope.ok) throw new Error("private scope setup failed");
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const outcome = createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `crq_${Math.random().toString(36).slice(2, 8)}`,
    recipe: overrides.recipe ?? videoRecipe(),
    capabilityProfiles: overrides.profiles ?? MINIMAX_GENERATION_PROFILES,
    availability: [
      { providerId: "hailuo-minimax", state: "connected" },
      { providerId: "seedance-volcengine", state: "connected" },
    ],
  });
  if (!outcome.ok) throw new Error(`request setup failed: ${JSON.stringify(outcome)}`);
  return {
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    threadId: thread.value.id,
    scopeId: scope.value.id,
  };
}

/** 按任务提交路径建一行 `creation_generation` 任务，scope 重新读一次保证与库内一致。 */
function createTaskRow(db: MarkArtLandDb, ids: RequestIds): TaskRow {
  const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
  if (!scope.ok) throw new Error("scope re-read failed");
  const taskCenter = new TaskCenter(db);
  return taskCenter.create(
    creationGenerationTaskInput(scope.value, {
      requestId: ids.requestId,
      attemptId: ids.attemptId,
    }),
  );
}

/** 读请求的事件类型序列，用来断言状态投影顺序。 */
function eventTypes(db: MarkArtLandDb, userId: string, requestId: string): string[] {
  const events = listGenerationEvents(db, userId, requestId);
  if (!events.ok) throw new Error("event read failed");
  return events.events.map((event) => event.type);
}

/** 读 attempt 行；缺失即 fixture 出错，直接抛出而不是让断言含糊失败。 */
function attemptRow(db: MarkArtLandDb, attemptId: string) {
  const row = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.id, attemptId))
    .get();
  if (!row) throw new Error("attempt row missing");
  return row;
}

/** 读请求行；缺失即 fixture 出错，直接抛出。 */
function requestRow(db: MarkArtLandDb, requestId: string) {
  const row = db
    .select()
    .from(generationRequests)
    .where(eq(generationRequests.id, requestId))
    .get();
  if (!row) throw new Error("request row missing");
  return row;
}

/** 读一个请求的全部输出行（一个 request 可能有多条候选）。 */
function outputRows(db: MarkArtLandDb, requestId: string) {
  return db
    .select()
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.requestId, requestId))
    .all();
}

interface FakeCall {
  method: string;
  url: string;
  /** POST 请求体（已解析）；厂商契约断言用，比如 content[] 里的内联 data URL。 */
  body?: Record<string, unknown>;
}

/** 把 `fetch` 的三种入参形态统一成字符串 URL，供假传输层分支匹配。 */
function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * 假厂商传输层：Hailuo H3 V2 的提交/查询，外加 worker 经 Data Root 拉取的媒体下载。
 *
 * poll 响应按顺序回放，用完后停在最后一条，所以用例写几段就精确决定要轮询几轮。
 * 命中不到的出站请求直接抛错，防止用例悄悄依赖没声明的网络调用。
 */
function makeVendorFetch(options: {
  submitBody?: Record<string, unknown>;
  submitError?: Error;
  pollSequence: Record<string, unknown>[];
}): { fetchImpl: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  let pollIndex = 0;
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    calls.push({
      method,
      url,
      ...(bodyText ? { body: JSON.parse(bodyText) as Record<string, unknown> } : {}),
    });
    if (method === "POST" && url.endsWith("/v2/video_generation")) {
      if (options.submitError) throw options.submitError;
      // 官方 v2 契约：成功响应只带 task_id，没有 base_resp。
      return jsonResponse(options.submitBody ?? { task_id: "job-h3-1" });
    }
    if (method === "POST" && url.endsWith("/contents/generations/tasks")) {
      if (options.submitError) throw options.submitError;
      return jsonResponse(options.submitBody ?? { id: "job-seed-1" });
    }
    if (method === "GET" && url.includes("/v2/query/video_generation/")) {
      const step = options.pollSequence[Math.min(pollIndex, options.pollSequence.length - 1)];
      pollIndex += 1;
      return jsonResponse(step);
    }
    if (method === "GET" && url.includes("/contents/generations/tasks/")) {
      const step = options.pollSequence[Math.min(pollIndex, options.pollSequence.length - 1)];
      pollIndex += 1;
      return jsonResponse(step);
    }
    if (method === "GET" && url === MEDIA_URL) {
      return new Response(VIDEO_BYTES, {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    throw new Error(`unexpected outbound call: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

describe("creation task scope projection (T-E04-F04-022, D-022)", () => {
  it("writes a private request's task row with the private scope and empty projectId", () => {
    const db = makeDb();
    seedUsersAndProject(db);
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    expect(task.scopeId).toBe(ids.scopeId);
    // tasks.project_id 是 NOT NULL：私有任务写空串哨兵，绝不写客户端选的项目 id。
    expect(task.projectId).toBe("");
    expect(task.type).toBe("creation_generation");
    expect(task.payload).toEqual({ requestId: ids.requestId, attemptId: ids.attemptId });
    expect(task.maxRetries).toBe(0); // D-025：重试 = 新建 attempt 行，由 API 层负责
    db.$client.close();
  });

  it("writes a project request's task row with scope id and project id aligned", () => {
    const db = makeDb();
    seedUsersAndProject(db);
    const scope = resolveCreationScope(db, "usr_1", { kind: "project", projectId: "prj_1" });
    if (!scope.ok) throw new Error("project scope setup failed");
    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "project", projectId: "prj_1" },
    });
    if (!thread.ok) throw new Error("thread setup failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_proj_1",
      recipe: videoRecipe(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: [{ providerId: "hailuo-minimax", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("request setup failed");
    const taskCenter = new TaskCenter(db);
    const task = taskCenter.create(
      creationGenerationTaskInput(scope.value, {
        requestId: outcome.requestId,
        attemptId: outcome.attemptId,
      }),
    );
    expect(task.scopeId).toBe(scope.value.id);
    expect(task.projectId).toBe("prj_1");
    db.$client.close();
  });
});

describe("creation_generation worker over a fake vendor transport", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "scope-t022-"));
    process.env.MARKARTLAND_DATA_DIR = dataDir;
  });

  afterEach(() => {
    delete process.env.MARKARTLAND_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("regression: marks video arriving during task cancellation as a late result (2026-09-21)", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    const vendor = makeVendorFetch({
      pollSequence: [{ status: "Success", task: { content: { url: MEDIA_URL } } }],
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input) === MEDIA_URL)
        applyTaskTerminalEffects(db, { ...task, state: "cancelled" });
      return vendor.fetchImpl(input, init);
    });
    try {
      await runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      });
      expect(requestRow(db, ids.requestId).state).toBe("cancelled");
      expect(attemptRow(db, ids.attemptId).state).toBe("cancelled");
      expect(outputRows(db, ids.requestId)[0]).toMatchObject({ state: "ready", lateResult: true });
      expect(
        eventTypes(db, "usr_1", ids.requestId).filter((type) => type === "late_result"),
      ).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      db.$client.close();
    }
  });

  it("runs the full happy path: submit → poll → materialize → settle with the canonical event order", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    const vendor = makeVendorFetch({
      pollSequence: [
        { status: "Processing" }, // 先回一轮进行中
        { status: "Success", task: { content: { url: MEDIA_URL } } },
      ],
    });
    const globalFetch = makeVendorFetch({ pollSequence: [] });
    vi.stubGlobal("fetch", globalFetch.fetchImpl);

    await runCreationGeneration(db, task, undefined, {
      fetchImpl: vendor.fetchImpl,
      sleep: async () => {},
    });

    // attempt 记下 provider 回执、稳定的计费引用与 succeeded 终态。计费本身由 API 层
    // （C-005）拼装：`withCreditCharge` 要从 projects 表解析账本 owner，而私有 scope 没有项目。
    const attempt = attemptRow(db, ids.attemptId);
    expect(attempt.state).toBe("succeeded");
    expect(attempt.remoteJobId).toBe("job-h3-1");
    expect(attempt.billingReference).toBe(`creation:${ids.requestId}:${ids.attemptId}`);
    expect(requestRow(db, ids.requestId).state).toBe("succeeded");

    // 输出行 + 不可变媒体版本，经 Data Root 落盘。
    const outputs = outputRows(db, ids.requestId);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.state).toBe("ready");
    expect(outputs[0]?.lateResult).toBe(false);
    expect(outputs[0]?.hasNativeAudio).toBe(true);
    const version = db
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, outputs[0]?.mediaVersionId ?? ""))
      .get();
    expect(version?.ownerUserId).toBe("usr_1");
    expect(version?.sha256).toBe(VIDEO_SHA256);
    expect(version?.byteLength).toBe(VIDEO_BYTES.byteLength);
    expect(version?.mediaType).toBe("video/mp4");
    expect(version && existsSync(materializeForProvider(version.dataRef))).toBe(true);

    // 事件投影（D-025）：accepted(request) → dispatching → queued → running →
    // candidate → completed(attempt) → completed(请求结算)。
    expect(eventTypes(db, "usr_1", ids.requestId)).toEqual([
      "accepted",
      "dispatching",
      "queued",
      "running",
      "candidate",
      "completed",
      "completed",
    ]);
    expect(vendor.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    vi.unstubAllGlobals();
    db.$client.close();
  });

  it("fails attempt, outputs and request when the poll reports vendor failure", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    // v2 实测形态：小写 failed + task.error.message（2026-10-04 MiniMax 2013 invalid param）。
    const vendor = makeVendorFetch({
      pollSequence: [
        {
          task: {
            status: "failed",
            error: {
              code: "2013",
              message:
                "content[1].image_url: invalid param: image url must be http(s):// or data:...;base64",
            },
          },
        },
      ],
    });
    vi.stubGlobal("fetch", vendor.fetchImpl);

    await expect(
      runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/content\[1\]\.image_url/);

    const attempt = attemptRow(db, ids.attemptId);
    expect(attempt.state).toBe("failed");
    expect(attempt.errorCode).toBe("provider_failed");
    expect(requestRow(db, ids.requestId).state).toBe("failed");
    const outputs = outputRows(db, ids.requestId);
    expect(outputs[0]?.state).toBe("failed");
    expect(outputs[0]?.errorReason).toBe(
      "content[1].image_url: invalid param: image url must be http(s):// or data:...;base64",
    );
    expect(eventTypes(db, "usr_1", ids.requestId)).toEqual([
      "accepted",
      "dispatching",
      "queued",
      "running",
      "partial",
      "failed",
      "failed",
    ]);
    vi.unstubAllGlobals();
    db.$client.close();
  });

  it("inlines a local first-frame input as a base64 data URL in the vendor submit body (2026-10-04)", async () => {
    // 回归：creation 视频编译路径曾把 materializeForProvider 出的宿主绝对路径直接塞进
    // content[].image_url，MiniMax 异步拒绝（2013 image url must be http(s):// or data:...;base64），
    // 本地却显示正常提交。本地文件必须先内联成 data URL。
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    mkdirSync(join(dataDir, "storage", "inputs"), { recursive: true });
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    writeFileSync(join(dataDir, "storage", "inputs", "fixture.png"), pngBytes);
    db.insert(mediaAssetVersions)
      .values({
        id: "mdv_fixture_png",
        ownerUserId: "usr_1",
        dataRef: "storage/inputs/fixture.png",
        sha256: "sha256-fixture-png",
        byteLength: pngBytes.byteLength,
        mediaKind: "image",
        mediaType: "image/png",
        displayName: "fixture.png",
        createdAt: 1,
      })
      .run();
    const recipe = {
      ...videoRecipe(),
      mode: "first",
      inputs: [
        {
          mediaVersionId: "mdv_fixture_png",
          role: "first_frame",
          ordinal: 0,
          frozenHash: "sha256-fixture-png",
          label: "fixture.png",
        },
      ],
    };
    const ids = seedPrivateRequest(db, { recipe });
    const task = createTaskRow(db, ids);
    const vendor = makeVendorFetch({
      pollSequence: [{ task: { status: "succeeded", content: { url: MEDIA_URL } } }],
    });
    vi.stubGlobal("fetch", vendor.fetchImpl);

    try {
      await runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      });

      const submit = vendor.calls.find(
        (call) => call.method === "POST" && call.url.endsWith("/v2/video_generation"),
      );
      expect(submit).toBeDefined();
      const content = submit?.body?.content as Array<Record<string, unknown>>;
      expect(content[0]).toMatchObject({ type: "text" });
      expect(content[1]).toMatchObject({ type: "image_url", role: "first_frame" });
      const imageUrl = (content[1]?.image_url as { url: string } | undefined)?.url ?? "";
      expect(imageUrl.startsWith("data:image/png;base64,")).toBe(true);
      // 宿主路径绝不能泄进厂商请求体：内联前的路径形态一旦出现，就是这次回归的原始 bug。
      expect(imageUrl).not.toContain("storage");
      expect(attemptRow(db, ids.attemptId).state).toBe("succeeded");
    } finally {
      vi.unstubAllGlobals();
      db.$client.close();
    }
  });

  it("records acceptance_unknown on a network failure and never resubmits the paid job", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    const vendor = makeVendorFetch({
      submitError: new Error("network unreachable"),
      pollSequence: [],
    });
    vi.stubGlobal("fetch", vendor.fetchImpl);

    await expect(
      runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/submission outcome is unknown/);

    const attempt = attemptRow(db, ids.attemptId);
    expect(attempt.state).toBe("acceptance_unknown");
    expect(attempt.remoteJobId).toBeNull();
    // 请求留在 accepted：没有任何被确认的回执。
    expect(requestRow(db, ids.requestId).state).toBe("accepted");

    // 第二次执行（任务重试或崩溃恢复）绝不能再提交一次：
    // 没有回执就无法知道厂商是否已经受理过第一次调用。
    await expect(
      runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/recover via provider lookup/);
    expect(vendor.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(eventTypes(db, "usr_1", ids.requestId)).toEqual([
      "accepted",
      "dispatching",
      "dispatching",
    ]);
    vi.unstubAllGlobals();
    db.$client.close();
  });

  it("keeps a cancelled request cancelled while still materializing the late success", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "seedance-volcengine", "https://ark.test/api/v3");
    const ids = seedPrivateRequest(db, {
      recipe: seedanceVideoRecipe(),
      profiles: SEEDANCE_GENERATION_PROFILES,
    });
    const task = createTaskRow(db, ids);
    // 首轮查询报厂商侧 cancelled；随后的确认查询截住了抢在取消标记之后的完成结果。
    const vendor = makeVendorFetch({
      pollSequence: [
        { status: "cancelled" },
        { status: "succeeded", content: { video_url: MEDIA_URL } },
      ],
    });
    vi.stubGlobal("fetch", vendor.fetchImpl);

    await runCreationGeneration(db, task, undefined, {
      fetchImpl: vendor.fetchImpl,
      sleep: async () => {},
    });

    // attempt 保持终态 cancelled，请求不被复活。
    expect(attemptRow(db, ids.attemptId).state).toBe("cancelled");
    expect(requestRow(db, ids.requestId).state).toBe("cancelled");
    // 但迟到的结果仍落成一行未选中的候选。
    const outputs = outputRows(db, ids.requestId);
    expect(outputs[0]?.state).toBe("ready");
    expect(outputs[0]?.lateResult).toBe(true);
    const version = db
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, outputs[0]?.mediaVersionId ?? ""))
      .get();
    expect(version?.sha256).toBe(VIDEO_SHA256);
    expect(eventTypes(db, "usr_1", ids.requestId)).toEqual([
      "accepted",
      "dispatching",
      "queued",
      "running",
      "cancelled",
      "candidate",
      "late_result",
    ]);
    // 付费提交只有一次：迟到路径不会重新派发。
    expect(vendor.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    vi.unstubAllGlobals();
    db.$client.close();
  });
});

// ── D-005 显式生成参数实际执行：seed 精确执行/冻结重放、fps 两分支、增强开关拒绝 ────────────────────────

/**
 * 供 ComfyUI 用的视频工作流：带一个可注入的采样器 seed，以及一个声明了 fps=30 的
 * `CreateVideo` 节点。假 ComfyUI 会把入队的 graph 留下来，断言就查这两个节点的 inputs。
 */
const COMFY_VIDEO_GRAPH = JSON.stringify({
  "14": { class_type: "CLIPTextEncode", inputs: { text: "old prompt" } },
  "8": { class_type: "KSampler", inputs: { seed: 1, steps: 20 } },
  "130": { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 30 } },
  "110": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
});

/**
 * ComfyUI 本地 provider 的 recipe；`seed` 缺省表示不指定，`frameRatePolicy` 决定 fps 取哪条分支。
 *
 * 与云端 recipe 的差别是分辨率字段走 `1080p`/`768P` 这类 provider 自己的取值，
 * 断言只看采样器 seed 与 `CreateVideo` 的 fps。
 */
function comfyVideoRecipe(
  overrides: {
    seed?: number;
    frameRatePolicy?: "provider_native" | "24fps";
  } = {},
) {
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
        frameRatePolicy: overrides.frameRatePolicy ?? "provider_native",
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

describe("D-005 显式生成参数实际执行（fake Comfy 捕获 graph）", () => {
  let dataDir = "";
  let submittedGraphs: Array<
    Record<string, { class_type: string; inputs: Record<string, unknown> }>
  > = [];
  let submissions = { count: 0 };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "d005-params-"));
    process.env.MARKARTLAND_DATA_DIR = dataDir;
    submittedGraphs = [];
    submissions = { count: 0 };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.MARKARTLAND_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** 假 ComfyUI：把每次入队的 graph body 都记下来供断言。 */
  function stubComfyFetch(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/prompt")) {
          submissions.count += 1;
          const body = JSON.parse(String(init?.body)) as {
            prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
          };
          submittedGraphs.push(body.prompt);
          return Response.json({ prompt_id: `job-${submissions.count}` });
        }
        if (/\/history\/job-\d+/.test(url)) {
          return Response.json({
            [`job-${submissions.count}`]: {
              status: { status_str: "success" },
              outputs: {
                "110": {
                  videos: [
                    { filename: `out-${submissions.count}.mp4`, subfolder: "", type: "output" },
                  ],
                },
              },
            },
          });
        }
        if (url.includes("/view?")) {
          return new Response(VIDEO_BYTES, {
            status: 200,
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
  }

  /**
   * 造 ComfyUI 的世界：provider 配置指向假域名，工作流表里放两个本地工作流 id，
   * 再建一条私有的生成请求与对应任务。
   *
   * 两个工作流 id 只为让选择策略有候选，graph 内容相同；`clientRequestId` 由调用方给，
   * 便于在同一次运行里区分多条请求。
   */
  function seedComfyWorld(
    recipe: unknown,
    clientRequestId: string,
  ): { db: MarkArtLandDb; ids: RequestIds; task: TaskRow } {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "comfyui", "http://workflow.test");
    db.insert(comfyApiFiles)
      .values(
        [
          COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoT2v,
          COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v,
          COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v,
        ].map((id, index) => ({
          id,
          name: `video-graph-${index}`,
          kind: "video",
          json: COMFY_VIDEO_GRAPH,
          status: "ready",
          createdAt: index + 1,
        })),
      )
      .run();
    const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
    if (!scope.ok) throw new Error("private scope setup failed");
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId,
      recipe,
      capabilityProfiles: COMFYUI_LOCAL_GENERATION_PROFILES,
      availability: [{ providerId: "comfyui", state: "connected" }],
    });
    if (!outcome.ok) throw new Error(`submit failed: ${JSON.stringify(outcome)}`);
    const ids: RequestIds = {
      requestId: outcome.requestId,
      attemptId: outcome.attemptId,
      threadId: thread.value.id,
      scopeId: scope.value.id,
    };
    const taskCenter = new TaskCenter(db);
    const task = taskCenter.create(
      creationGenerationTaskInput(
        { id: ids.scopeId, kind: "private", projectId: null },
        { requestId: ids.requestId, attemptId: ids.attemptId },
      ),
    );
    return { db, ids, task };
  }

  /** 从捕获的 graph 里按 `class_type` 找第一个节点，找不到返回 undefined 让断言报错。 */
  function capturedNode(
    graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>,
    classType: string,
  ): { inputs: Record<string, unknown> } | undefined {
    return Object.values(graph).find((node) => node.class_type === classType);
  }

  it("指定 seed 精确执行且恢复重放一致：捕获 graph 的 sampler seed 与冻结值相等", async () => {
    stubComfyFetch();
    const { db, ids, task } = seedComfyWorld(comfyVideoRecipe({ seed: 424242 }), "d005-seed-1");
    await runCreationGeneration(db, task);

    const sampler = capturedNode(submittedGraphs[0]!, "KSampler");
    expect(sampler?.inputs.seed).toBe(424242);
    // 冻结进 request 行的 seed 与 provider 输入一致（重放同源）。
    const stored = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, ids.requestId))
      .get()!;
    expect((stored.recipe as { controls: { seed?: number } }).controls.seed).toBe(424242);

    // 恢复重放同一 attempt：捕获的 seed 仍精确等于 424242（不重新随机）。
    db.update(generationRequests)
      .set({ state: "accepted" })
      .where(eq(generationRequests.id, ids.requestId))
      .run();
    db.update(generationAttempts)
      .set({ state: "created" })
      .where(eq(generationAttempts.id, ids.attemptId))
      .run();
    db.update(generationRequestOutputs)
      .set({ state: "placeholder", mediaVersionId: null })
      .where(eq(generationRequestOutputs.attemptId, ids.attemptId))
      .run();
    await runCreationGeneration(db, task);
    expect(capturedNode(submittedGraphs[1]!, "KSampler")?.inputs.seed).toBe(424242);
    expect(submissions.count).toBe(2);
    db.$client.close();
  });

  it("未指定 seed：提交时生成并冻结，两次独立提交得到不同冻结 seed", async () => {
    stubComfyFetch();
    const a = seedComfyWorld(comfyVideoRecipe(), "d005-noseed-a");
    await runCreationGeneration(a.db, a.task);
    const b = seedComfyWorld(comfyVideoRecipe(), "d005-noseed-b");
    await runCreationGeneration(b.db, b.task);

    const storedA = a.db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, a.ids.requestId))
      .get()!;
    const storedB = b.db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, b.ids.requestId))
      .get()!;
    const seedA = (storedA.recipe as { controls: { seed?: number } }).controls.seed;
    const seedB = (storedB.recipe as { controls: { seed?: number } }).controls.seed;
    expect(seedA).toBeDefined();
    expect(seedB).toBeDefined();
    expect(seedA).not.toBe(seedB);
    expect(capturedNode(submittedGraphs[0]!, "KSampler")?.inputs.seed).toBe(seedA);
    expect(capturedNode(submittedGraphs[1]!, "KSampler")?.inputs.seed).toBe(seedB);
    a.db.$client.close();
    b.db.$client.close();
  });

  it("frameRatePolicy 两分支有执行证据：24fps 强制覆盖 fps=30 工作流；provider_native 保留 30", async () => {
    stubComfyFetch();
    const pinned = seedComfyWorld(comfyVideoRecipe({ frameRatePolicy: "24fps" }), "d005-fps-24");
    await runCreationGeneration(pinned.db, pinned.task);
    expect(capturedNode(submittedGraphs[0]!, "CreateVideo")?.inputs.fps).toBe(24);
    pinned.db.$client.close();

    const native = seedComfyWorld(
      comfyVideoRecipe({ frameRatePolicy: "provider_native" }),
      "d005-fps-native",
    );
    await runCreationGeneration(native.db, native.task);
    expect(capturedNode(submittedGraphs[1]!, "CreateVideo")?.inputs.fps).toBe(30);
    native.db.$client.close();
  });

  it("promptEnhancement=true：提交前 typed 拒绝且零副作用", () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "comfyui", "http://workflow.test");
    const recipe = comfyVideoRecipe();
    (recipe.controls as { promptEnhancement: boolean }).promptEnhancement = true;
    const scope = resolveCreationScope(db, "usr_1", { kind: "private" });
    if (!scope.ok) throw new Error("scope failed");
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "d005-enhance",
      recipe,
      capabilityProfiles: COMFYUI_LOCAL_GENERATION_PROFILES,
      availability: [{ providerId: "comfyui", state: "connected" }],
    });
    expect(outcome).toMatchObject({ ok: false, kind: "invalid_recipe" });
    expect((outcome as { message?: string }).message).toContain("prompt_enhancement_unsupported");
    expect(db.select().from(generationRequests).all()).toHaveLength(0);
    db.$client.close();
  });
});

describe("worker registry keeps every legacy type plus creation_generation", () => {
  it("registers all task types with no removal and no second queue", () => {
    const db = makeDb();
    const registered = new Map<string, unknown>();
    const recorder = {
      registerWorker: (type: TaskType, worker: unknown) => {
        registered.set(type, worker);
      },
    } as unknown as TaskCenter;
    registerWorkers(db, recorder);
    expect([...registered.keys()].sort()).toEqual([...TaskType.options].sort());
    // 新类型进的是同一个注册表，legacy 的项目派发面没有被动过。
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
    db.$client.close();
  });
});
