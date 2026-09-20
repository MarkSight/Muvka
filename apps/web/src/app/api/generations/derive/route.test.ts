import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * T-E04-F05-019 route-level contract tests (D-011).
 *
 * Real SQLite (:memory:) database, real commands, the real route handler and a
 * REAL TaskCenter instance. Only the cookie-session guard is stubbed, because
 * next/headers cookies() has no request scope under vitest.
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
const { createGenerationRequest } = await import(
  "@/lib/server/dataObjects/generationRequestCommands"
);
const { COMFYUI_LOCAL_GENERATION_PROFILES } = await import("@markartland/providers");

const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-i2v:cwf_mty9pwrasxnp71d1";

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();

// The registry needs a real enabled provider_configs row, exactly like production.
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

const DERIVE_URL = "http://localhost/api/generations/derive";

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

function post(body: unknown) {
  return POST(
    new Request(DERIVE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** Creates a private thread and submits a generation to get a real candidate. */
function createSourceCandidate(userId = "usr_1"): string {
  const threadId = createPrivateThread(userId);
  const outcome = createGenerationRequest(db, {
    userId,
    threadId,
    clientRequestId: `derive-src-${Date.now()}`,
    recipe: videoRecipe(),
    capabilityProfiles: COMFYUI_LOCAL_GENERATION_PROFILES,
    availability: [{ providerId: "comfyui", state: "connected" }],
  });
  if (!outcome.ok) throw new Error(`source setup failed: ${JSON.stringify(outcome)}`);

  // The first output of the request is our candidate.
  const output = db
    .select({ id: generationRequestOutputs.id })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.requestId, outcome.requestId))
    .get();
  if (!output) throw new Error("no output found for source request");
  return output.id;
}

function createPrivateThread(userId = "usr_1"): string {
  const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function requestRows() {
  return db.select().from(generationRequests).all();
}

function outputRows() {
  return db.select().from(generationRequestOutputs).all();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  // FK-safe wipe.
  db.delete(tasks).run();
  db.delete(generationRequestInputs).run();
  db.delete(generationRequestOutputs).run();
  db.delete(generationAttempts).run();
  db.delete(generationEvents).run();
  db.delete(generationRequests).run();
  db.delete(creationThreads).run();
  db.delete(creationScopes).run();
});

describe("POST /api/generations/derive", () => {
  it("creates a variant derivation from a source candidate", async () => {
    const candidateId = createSourceCandidate();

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

    // Verify lineage is linked.
    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derived).toBeDefined();
    expect(derived?.parentRequestId).toBeDefined();
    expect(derived?.sourceCandidateId).toBe(candidateId);
    expect(derived?.operation).toBe("variant");

    // Verify both source and derived requests exist.
    expect(requestRows()).toHaveLength(2);
  });

  it("creates an extend derivation", async () => {
    const candidateId = createSourceCandidate();

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "extend",
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      requestId: string;
      attemptId: string;
      threadId: string;
      operation: string;
    };
    expect(body.operation).toBe("extend");

    const derived = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, body.requestId))
      .get();
    expect(derived?.operation).toBe("extend");
  });

  it("creates a regenerate derivation", async () => {
    const candidateId = createSourceCandidate();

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
    const candidateId = createSourceCandidate();

    // Get the source's thread.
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

    // The new request belongs to the same thread.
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
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
  });

  it("returns 400 when operation is missing", async () => {
    const response = await post({ sourceCandidateId: "gout_1" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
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
      expect(await response.json()).toMatchObject({ error: "invalid_input" });
    }
  });

  it("persists output rows for the derivation", async () => {
    const threadId = createPrivateThread();
    // Use only the image profile from the local registry for this test.
    const imageProfiles = COMFYUI_LOCAL_GENERATION_PROFILES.filter((p) => p.modality === "image");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId,
      clientRequestId: `derive-img-${Date.now()}`,
      recipe: {
        modality: "image",
        mode: "text",
        prompt: { text: "A scenic landscape" },
        inputs: [],
        output: { image: { count: 1, aspect: "16:9", resolution: "768P", format: "png" } },
        controls: { promptEnhancement: false },
        selection: { policy: "auto" },
      },
      capabilityProfiles: imageProfiles,
      availability: [{ providerId: "comfyui", state: "connected" }],
    });
    if (!outcome.ok) throw new Error("source setup failed");

    const candidateId = db
      .select({ id: generationRequestOutputs.id })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.requestId, outcome.requestId))
      .get()!.id;

    const beforeCount = outputRows().length;

    const response = await post({
      sourceCandidateId: candidateId,
      operation: "variant",
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as { requestId: string };
    const derivedOutputs = outputRows().filter((o) => o.requestId === body.requestId);
    expect(derivedOutputs.length).toBeGreaterThanOrEqual(1);
    expect(outputRows().length).toBeGreaterThan(beforeCount);
  });
});
