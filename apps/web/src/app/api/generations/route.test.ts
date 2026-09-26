import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * T-E05-F03-028 route-level contract tests (C-005, D-002/D-024).
 *
 * Real SQLite (:memory:) database, real commands, the real route handler and a
 * REAL TaskCenter instance over the same database injected through the mocked
 * serverContext — a vi.fn fake would make the "one task per request"
 * idempotency assertion self-referential, while the real center proves it
 * against actual task rows (same harness choice as
 * creation/threads/route.test.ts: only the cookie-session guard is stubbed,
 * because next/headers cookies() has no request scope under vitest).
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

// Text-only H3 drafts run on the dedicated Config A text-to-video workflow.
const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_9dd4d011930123fe";

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
// The registry now points only at the local ComfyUI connection (2026-09-13,
// discarding the unconfigured cloud vendor profiles) — a submission needs a
// real enabled provider_configs row, exactly like production.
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

interface VideoRecipeOverrides {
  audioIntent?: "silent" | "native";
  prompt?: string;
}

/**
 * 768P + native audio only exists on the MiniMax-H3 family; flipping
 * audioIntent to "silent" leaves no legal profile anywhere in the frozen
 * registry while still producing the audio_output_unsupported conflict (same
 * fixture as generations/validate/route.test.ts).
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

function post(body: unknown) {
  return POST(
    new Request(GENERATIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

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
  // FK-safe wipe (foreign_keys=ON; restrict edges point at scopes/versions).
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

describe("POST /api/generations", () => {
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
    expect(task.maxRetries).toBe(0); // D-025: retry = new attempt row, owned by the API
    // Scope-truth projection (D-022): the task row carries the thread's private
    // scope id and the "" projectId sentinel — never a client-chosen project.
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

    // createOrReuseActive only matches pending/running rows; the all-states
    // lookup is what keeps a terminal replay from queueing a second paid job.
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
    // The resolver's failure shape is forwarded verbatim: per-profileRef detail
    // over the full frozen (local-only) registry, all three profiles rejected
    // (1 image + 2 video).
    expect(body.conflicts.ok).toBe(false);
    expect(body.conflicts.conflicts).toHaveLength(4);
    const codes = body.conflicts.conflicts.flatMap((entry) =>
      entry.conflicts.map((conflict) => conflict.code),
    );
    expect(codes).toContain("audio_output_unsupported");
    expect(taskRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
  });

  it("reads a foreign thread as not found and persists nothing", async () => {
    const threadId = createPrivateThread(); // usr_1's thread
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
