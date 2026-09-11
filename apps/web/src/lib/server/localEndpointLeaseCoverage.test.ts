import { join } from "node:path";
import {
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import type { ComfyGraph } from "@markartland/providers";
import { GenerationIntentSchema } from "@markartland/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runComfyJob } from "./comfyClient";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount } from "./commerce";
import { buildRecordingLlmClient } from "./llm";
import { localEndpointLease, runWithLocalEndpointLease } from "./schedulerPolicy";

const comfyGraph: ComfyGraph = {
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
};

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedLmStudio(db: ReturnType<typeof makeDb>) {
  db.insert(providerConfigs)
    .values({
      id: "pcf_lmstudio_lease",
      providerId: "lmstudio",
      enabled: true,
      inputValues: { baseUrl: "http://lmstudio.test/v1" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
}

/**
 * The lease flow runs real text calls through the official credit boundary
 * (D-007/D-008), so the owning project needs a billable account with a
 * tariff for the lmstudio text model.
 */
function seedBillableLeaseProject(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({ id: "usr_lease", name: "Lease", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project-lease", userId: "usr_lease", name: "Lease", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(settings)
    .values({
      key: "commerce.config.v1",
      value: JSON.stringify({
        ...DEFAULT_COMMERCE_CONFIG,
        tariffs: [
          {
            providerId: "lmstudio",
            model: "local-model",
            kind: "text",
            unit: "token",
            creditsPerUnit: 1,
          },
        ],
      }),
    })
    .run();
  adjustAccount(db, "usr_admin", {
    userId: "usr_lease",
    tier: "free",
    targetBalance: 1_000_000,
    expiresAt: null,
    reason: "lease test seed",
    requestId: "seed-lease-balance",
  });
}

function lmResponse(): Response {
  return Response.json({
    id: "chatcmpl-lease",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: '{"ok":true}' },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 100; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("D-152 local endpoint lease coverage", () => {
  it("regression: interactive LM Studio text and vision calls wait behind a ComfyUI transport", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/chat/completions")) {
          events.push("lmstudio:request");
          return lmResponse();
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const db = makeDb();
    seedLmStudio(db);
    seedBillableLeaseProject(db);
    const client = buildRecordingLlmClient(db, "project-lease", "lease-test");
    let releaseComfy!: () => void;
    const comfyHeld = new Promise<void>((resolve) => {
      releaseComfy = resolve;
    });
    const holder = localEndpointLease.run(
      "comfyui",
      async () => {
        events.push("comfy:entered");
        await comfyHeld;
        events.push("comfy:released");
      },
      { switchWaitMs: 0, timeoutMs: 1_000 },
    );
    await Promise.resolve();
    const textCall = client.call({
      system: "system",
      messages: [{ role: "user", content: "text" }],
      tools: [],
      model: "lmstudio::local-model",
      purpose: "worker_text",
    });
    const visionCall = client.call({
      system: "system",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
        },
      ],
      tools: [],
      model: "lmstudio::local-model",
      purpose: "structured_generation",
    });

    try {
      await flushMicrotasks();
      expect(events).toEqual(["comfy:entered"]);
    } finally {
      releaseComfy();
      await vi.runAllTimersAsync();
      await holder;
      await Promise.allSettled([textCall, visionCall]);
    }

    await expect(textCall).resolves.toMatchObject({ text: '{"ok":true}' });
    await expect(visionCall).resolves.toMatchObject({ text: '{"ok":true}' });
    expect(events).toEqual([
      "comfy:entered",
      "comfy:released",
      "lmstudio:request",
      "lmstudio:request",
    ]);
  });

  it("regression: a batch-external ComfyUI job waits behind an LM Studio transport", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/prompt")) {
          events.push("comfy:prompt");
          controller.abort();
          return Response.json({ prompt_id: "prompt-lease" });
        }
        if (url.endsWith("/history/prompt-lease")) {
          events.push("comfy:history");
          return Response.json({
            "prompt-lease": {
              status: { status_str: "success" },
              outputs: {
                "110": { videos: [{ filename: "out.mp4", subfolder: "", type: "output" }] },
              },
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    let releaseLmStudio!: () => void;
    const lmStudioHeld = new Promise<void>((resolve) => {
      releaseLmStudio = resolve;
    });
    const holder = localEndpointLease.run(
      "lmstudio",
      async () => {
        events.push("lmstudio:entered");
        await lmStudioHeld;
        events.push("lmstudio:released");
      },
      { switchWaitMs: 0, timeoutMs: 1_000 },
    );
    await Promise.resolve();
    const comfyCall = runComfyJob(
      "http://comfy.test",
      JSON.stringify(comfyGraph),
      GenerationIntentSchema.parse({
        modality: "video",
        content: { text: "move" },
        material: [],
      }),
      controller.signal,
    );
    const comfyResult = comfyCall.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    try {
      await flushMicrotasks();
      expect(events).toEqual(["lmstudio:entered"]);
    } finally {
      releaseLmStudio();
      await vi.runAllTimersAsync();
      await holder;
    }

    const result = await comfyResult;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected ComfyUI call to be cancelled");
    expect(result.error).toMatchObject({ message: "cancelled" });
    expect(events).toEqual(["lmstudio:entered", "lmstudio:released", "comfy:prompt"]);
  });

  it("does not serialize a remote provider behind a local endpoint", async () => {
    let releaseComfy!: () => void;
    const comfyHeld = new Promise<void>((resolve) => {
      releaseComfy = resolve;
    });
    const holder = localEndpointLease.run("comfyui", () => comfyHeld, {
      switchWaitMs: 0,
      timeoutMs: 1_000,
    });
    await Promise.resolve();

    let remoteRan = false;
    await runWithLocalEndpointLease("openai-compatible", async () => {
      remoteRan = true;
    });
    expect(remoteRan).toBe(true);

    releaseComfy();
    await holder;
  });
});
