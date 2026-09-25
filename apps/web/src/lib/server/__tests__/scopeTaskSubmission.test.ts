// Regression coverage: docs/fixlog/2026-09-21-eight-fixes.md
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

const T0 = 1_700_000_000_000;
const MEDIA_URL = "https://media.test/clip-1.mp4";
const VIDEO_BYTES = new Uint8Array([0x66, 0x6b, 0x70, 0x34, 0x30, 0x32, 0x32]); // "fkp4022"
const VIDEO_SHA256 = createHash("sha256").update(VIDEO_BYTES).digest("hex");

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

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

function seedProviderConfig(db: MarkArtLandDb, providerId: string, baseUrl: string): void {
  db.insert(providerConfigs)
    .values({
      id: `pcfg_${providerId}`,
      providerId,
      userId: null, // system tier — resolvable for every owner
      enabled: true,
      inputValues: { apiKey: "test-key", baseUrl },
      enabledModels: [],
    })
    .run();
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

function eventTypes(db: MarkArtLandDb, userId: string, requestId: string): string[] {
  const events = listGenerationEvents(db, userId, requestId);
  if (!events.ok) throw new Error("event read failed");
  return events.events.map((event) => event.type);
}

function attemptRow(db: MarkArtLandDb, attemptId: string) {
  const row = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.id, attemptId))
    .get();
  if (!row) throw new Error("attempt row missing");
  return row;
}

function requestRow(db: MarkArtLandDb, requestId: string) {
  const row = db
    .select()
    .from(generationRequests)
    .where(eq(generationRequests.id, requestId))
    .get();
  if (!row) throw new Error("request row missing");
  return row;
}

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
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Fake vendor transport: Hailuo H3 V2 submit/query + the media download the
 * worker pulls through the Data Root. Poll bodies are replayed in order —
 * the last one repeats, so tests pin exactly how many poll rounds they need.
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
    calls.push({ method, url });
    if (method === "POST" && url.endsWith("/v2/video_generation")) {
      if (options.submitError) throw options.submitError;
      return jsonResponse(
        options.submitBody ?? { task_id: "job-h3-1", base_resp: { status_code: 0 } },
      );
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
    // tasks.project_id is NOT NULL: a private task carries the "" sentinel,
    // never a client-chosen project id.
    expect(task.projectId).toBe("");
    expect(task.type).toBe("creation_generation");
    expect(task.payload).toEqual({ requestId: ids.requestId, attemptId: ids.attemptId });
    expect(task.maxRetries).toBe(0); // D-025: retry = new attempt row, owned by the API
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
        { status: "Processing" }, // one in-flight round first
        { status: "Success", task: { content: { url: MEDIA_URL } } },
      ],
    });
    const globalFetch = makeVendorFetch({ pollSequence: [] });
    vi.stubGlobal("fetch", globalFetch.fetchImpl);

    await runCreationGeneration(db, task, undefined, {
      fetchImpl: vendor.fetchImpl,
      sleep: async () => {},
    });

    // Attempt carries the provider receipt, the stable billing reference and
    // the succeeded terminal state (billing itself is assembled at the C-005
    // API layer: withCreditCharge resolves its ledger owner from the projects
    // table, which a private scope does not have — see the task record).
    const attempt = attemptRow(db, ids.attemptId);
    expect(attempt.state).toBe("succeeded");
    expect(attempt.remoteJobId).toBe("job-h3-1");
    expect(attempt.billingReference).toBe(`creation:${ids.requestId}:${ids.attemptId}`);
    expect(requestRow(db, ids.requestId).state).toBe("succeeded");

    // Output + immutable media version, materialized through the Data Root.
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

    // Event projection (D-025): accepted(request) → dispatching → queued →
    // running → candidate → completed(attempt) → completed(request settle).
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

  it("fails attempt, outputs and request when the poll reports Fail", async () => {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "hailuo-minimax", "https://vendor.test");
    const ids = seedPrivateRequest(db);
    const task = createTaskRow(db, ids);
    const vendor = makeVendorFetch({
      pollSequence: [{ status: "Fail", task: { content: { message: "policy blocked" } } }],
    });
    vi.stubGlobal("fetch", vendor.fetchImpl);

    await expect(
      runCreationGeneration(db, task, undefined, {
        fetchImpl: vendor.fetchImpl,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/policy blocked/);

    const attempt = attemptRow(db, ids.attemptId);
    expect(attempt.state).toBe("failed");
    expect(attempt.errorCode).toBe("provider_failed");
    expect(requestRow(db, ids.requestId).state).toBe("failed");
    const outputs = outputRows(db, ids.requestId);
    expect(outputs[0]?.state).toBe("failed");
    expect(outputs[0]?.errorReason).toBe("policy blocked");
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
    // The request never leaves "accepted" — nothing was confirmed.
    expect(requestRow(db, ids.requestId).state).toBe("accepted");

    // A second execution (task retry, crash recovery) must NOT submit again:
    // without a receipt nobody knows whether the vendor accepted the first call.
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
    // First poll reports vendor-side cancelled; the confirmation poll then
    // catches the completion that raced past the cancel marker.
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

    // The attempt stays terminal-cancelled; the request is NOT resurrected.
    expect(attemptRow(db, ids.attemptId).state).toBe("cancelled");
    expect(requestRow(db, ids.requestId).state).toBe("cancelled");
    // ...but the late result is materialized as an unselected candidate.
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
    // Exactly one paid submit — the late path never re-dispatches.
    expect(vendor.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    vi.unstubAllGlobals();
    db.$client.close();
  });
});

// ---------------------------------------------------------------------------
// D-005 显式生成参数实际执行：seed 精确执行/冻结重放、fps 两分支、增强开关拒绝
// ---------------------------------------------------------------------------

/** Video workflow with a reachable sampler seed input and a declared fps=30
 * CreateVideo node — the fake Comfy captures the queued graph for assertions. */
const COMFY_VIDEO_GRAPH = JSON.stringify({
  "14": { class_type: "CLIPTextEncode", inputs: { text: "old prompt" } },
  "8": { class_type: "KSampler", inputs: { seed: 1, steps: 20 } },
  "130": { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 30 } },
  "110": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
});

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

  /** Fake Comfy capturing every queued graph body. */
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

  function seedComfyWorld(
    recipe: unknown,
    clientRequestId: string,
  ): { db: MarkArtLandDb; ids: RequestIds; task: TaskRow } {
    const db = makeDb();
    seedUsersAndProject(db);
    seedProviderConfig(db, "comfyui", "http://workflow.test");
    db.insert(comfyApiFiles)
      .values(
        [COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v, COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v].map(
          (id, index) => ({
            id,
            name: `video-graph-${index}`,
            kind: "video",
            json: COMFY_VIDEO_GRAPH,
            status: "ready",
            createdAt: index + 1,
          }),
        ),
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
    // The new type joined the SAME registry — the legacy project dispatch
    // surface is untouched.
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
