/**
 * 试生成 worker 的契约测试（T-E07-F02-101，设计 D-1211）：个人连接限定、凭证指纹、取消清理、失败分类，
 * 以及「交换记录与错误详情都不含密钥」。
 *
 * 真实依赖：内存 SQLite（跑真实迁移）+ R: 下的临时 Data Root。供应商端点一律是注入的 mock fetch，
 * 不访问真实供应商；视频轮询用注入的 sleep，不真等。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  createDb,
  providerConfigs,
  providerTrials,
  resolveDataPath,
  runMigrations,
  users,
} from "@muvka/db";
import type { TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderTrial, loadTrialRow } from "./dataObjects/providerTrialCommands";
import { findVisibleProviderDefinition } from "./providerDefinitions";
import {
  ProviderTrialError,
  buildTrialRequestParams,
  runProviderTrial,
  trialCredentialFingerprint,
  trialModelSupport,
} from "./providerTrialWorker";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-provider-trial";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "worker-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const SECRET = "sk-SECRET-1234567890abcdef";
const IMAGE_MODEL = "doubao-seedream-4-0-250828";
const VIDEO_MODEL = "viduq3-turbo";
const TTS_MODEL = "default-tts";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

let db: MuvkaDb;
let counter = 0;

function seed(): MuvkaDb {
  const fresh = createDb(":memory:");
  runMigrations(fresh);
  fresh
    .insert(users)
    .values([
      { id: "usr_1", name: "one", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "usr_2", name: "two", passwordHash: "h", locale: "en", createdAt: 2 },
    ])
    .run();
  fresh
    .insert(providerConfigs)
    .values([
      {
        id: "pcf_image",
        providerId: "doubao-seedream",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: true,
      },
      {
        id: "pcf_video",
        providerId: "vidu",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: true,
      },
      {
        id: "pcf_tts",
        providerId: "generic-tts",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET, baseUrl: "http://tts.test" },
        lastTestOk: true,
      },
      {
        id: "pcf_system",
        providerId: "doubao-seedream",
        userId: null,
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: true,
      },
    ])
    .run();
  return fresh;
}

type Seeded = "pcf_image" | "pcf_video" | "pcf_tts" | "pcf_system";

const CONNECTIONS: Record<
  Seeded,
  { providerId: string; modelName: string; kind: "image" | "video" | "tts"; userId: string }
> = {
  pcf_image: {
    providerId: "doubao-seedream",
    modelName: IMAGE_MODEL,
    kind: "image",
    userId: "usr_1",
  },
  pcf_video: { providerId: "vidu", modelName: VIDEO_MODEL, kind: "video", userId: "usr_1" },
  pcf_tts: { providerId: "generic-tts", modelName: TTS_MODEL, kind: "tts", userId: "usr_1" },
  pcf_system: {
    providerId: "doubao-seedream",
    modelName: IMAGE_MODEL,
    kind: "image",
    userId: "usr_1",
  },
};

/** 建一条排队中的试生成行，返回行 id 与一个指向它的任务行替身。 */
function queueTrial(config: Seeded, overrides: { fingerprint?: string; prompt?: string } = {}) {
  const connection = CONNECTIONS[config];
  const def = findVisibleProviderDefinition(db, "usr_1", connection.providerId);
  if (!def) throw new Error("definition missing");
  const params = buildTrialRequestParams(def, connection.modelName, overrides.prompt);
  if (!params) throw new Error("trial params unavailable");
  const row = db.select().from(providerConfigs).where(eq(providerConfigs.id, config)).get();
  counter += 1;
  const created = createProviderTrial(db, {
    userId: connection.userId,
    requestId: `request-${counter}-padding`,
    providerConfigId: config,
    providerId: connection.providerId,
    modelName: connection.modelName,
    kind: connection.kind,
    credentialFingerprint:
      overrides.fingerprint ?? trialCredentialFingerprint({ inputValues: row?.inputValues ?? {} }),
    requestParams: params,
  });
  if (!created.ok) throw new Error(`create failed: ${created.code}`);
  const task = {
    id: `tsk_${counter}`,
    projectId: "",
    type: "provider_trial",
    relatedObject: { kind: "provider_trial", id: created.value.id },
    payload: {},
  } as unknown as TaskRow;
  return { trialId: created.value.id, task };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 所有序列化出来的行内容都不得含密钥。 */
function expectNoSecret(trialId: string) {
  const row = loadTrialRow(db, trialId);
  expect(JSON.stringify(row)).not.toContain(SECRET);
  expect(JSON.stringify(row)).not.toContain("1234567890abcdef");
}

const noSleep = { sleep: async () => {}, pollIntervalMs: 1 };

function resultFiles(): string[] {
  const dir = join(dataDir, "provider-trials", "usr_1");
  return existsSync(dir) ? readdirSync(dir) : [];
}

beforeEach(() => {
  db = seed();
  rmSync(join(dataDir, "provider-trials"), { recursive: true, force: true });
});

describe("trialModelSupport / buildTrialRequestParams", () => {
  const defOf = (providerId: string) => {
    const def = findVisibleProviderDefinition(db, "usr_1", providerId);
    if (!def) throw new Error("definition missing");
    return def;
  };

  it("图片、厂商视频、带音色的 TTS 可试，文本与本地工作流不可试", () => {
    expect(trialModelSupport(defOf("doubao-seedream"), IMAGE_MODEL)?.kind).toBe("image");
    expect(trialModelSupport(defOf("vidu"), VIDEO_MODEL)?.kind).toBe("video");
    expect(trialModelSupport(defOf("generic-tts"), TTS_MODEL)?.kind).toBe("tts");
    expect(trialModelSupport(defOf("qwen-studio"), "Qwen3.8-27B-FP8")).toBeNull();
    expect(trialModelSupport(defOf("comfyui"), "comfyui-image")).toBeNull();
    expect(trialModelSupport(defOf("doubao-seedream"), "no-such-model")).toBeNull();
  });

  it("没有声明音色的 TTS 模型不可试", () => {
    expect(
      trialModelSupport(defOf("qwen3-tts-voicedesign-local"), "Qwen3-TTS-12Hz-1.7B-VoiceDesign"),
    ).toBeNull();
  });

  it("视频取最短时长、最低清晰度、16:9、不带音频与任何专属参数", () => {
    const params = buildTrialRequestParams(defOf("vidu"), VIDEO_MODEL);
    expect(params).toMatchObject({
      kind: "video",
      mode: "text",
      durationSec: 2,
      resolution: "540p",
      aspect: "16:9",
      generateAudio: false,
    });
    expect(params).not.toHaveProperty("modelParameters");
  });

  it("图片最低档 1K、1 张，用户提示词覆盖固定常量", () => {
    const fixed = buildTrialRequestParams(defOf("doubao-seedream"), IMAGE_MODEL);
    const custom = buildTrialRequestParams(defOf("doubao-seedream"), IMAGE_MODEL, "a red cube");
    expect(fixed).toMatchObject({ kind: "image", size: "1K", n: 1 });
    expect(custom).toMatchObject({ prompt: "a red cube" });
    expect(fixed).not.toMatchObject({ prompt: "a red cube" });
  });
});

describe("runProviderTrial", () => {
  it("图片成功：落结果文件、记脱敏交换，行里没有密钥", async () => {
    const { trialId, task } = queueTrial("pcf_image");
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: [{ url: "https://cdn.test/out.png" }] }),
    ) as unknown as typeof fetch;
    const downloadFetch = vi.fn(
      async () => new Response(PNG, { headers: { "content-type": "image/png" } }),
    ) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl, downloadFetch });

    const row = loadTrialRow(db, trialId);
    expect(row?.state).toBe("succeeded");
    expect(row?.resultMediaType).toBe("image/png");
    expect(readFileSync(resolveDataPath(row?.resultRef ?? "")).equals(PNG)).toBe(true);
    expect((row?.exchanges as unknown[]).length).toBeGreaterThan(0);
    const sent = JSON.stringify(row?.exchanges);
    expect(sent).toContain("[redacted]");
    expectNoSecret(trialId);
  });

  it("mock 端点在响应体里回显密钥：交换记录与 errorDetail 均不含密钥，记 provider_rejected", async () => {
    const { trialId, task } = queueTrial("pcf_image");
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: `invalid key ${SECRET}` } }, 401),
    ) as unknown as typeof fetch;
    const thrown = await runProviderTrial(db, task, undefined, { fetchImpl }).catch((e) => e);
    expect(thrown).toBeInstanceOf(ProviderTrialError);
    expect(String((thrown as Error).message)).not.toContain(SECRET);

    const row = loadTrialRow(db, trialId);
    expect(row).toMatchObject({ state: "failed", errorCode: "provider_rejected" });
    expect(row?.errorDetail?.length ?? 0).toBeLessThanOrEqual(512);
    expectNoSecret(trialId);
    expect(resultFiles()).toEqual([]);
  });

  it("5xx 且没有作业号：记 submission_unknown 并说明远端可能已接单", async () => {
    const { trialId, task } = queueTrial("pcf_image");
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: `upstream ${SECRET}` }, 503),
    ) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl }).catch(() => {});
    const row = loadTrialRow(db, trialId);
    expect(row).toMatchObject({ state: "failed", errorCode: "submission_unknown" });
    expect(row?.errorDetail).toMatch(/may have|已/i);
    expectNoSecret(trialId);
  });

  it("系统连接被拒 trial_requires_personal_connection 且不发任何请求", async () => {
    const { trialId, task } = queueTrial("pcf_system");
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const thrown = await runProviderTrial(db, task, undefined, { fetchImpl }).catch((e) => e);
    expect(thrown).toMatchObject({ code: "trial_requires_personal_connection" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(loadTrialRow(db, trialId)).toMatchObject({
      state: "failed",
      errorCode: "trial_requires_personal_connection",
    });
  });

  it("凭证指纹变化被拒 trial_credentials_changed 且不发任何请求", async () => {
    const { trialId, task } = queueTrial("pcf_image", { fingerprint: "stale-fingerprint" });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const thrown = await runProviderTrial(db, task, undefined, { fetchImpl }).catch((e) => e);
    expect(thrown).toMatchObject({ code: "trial_credentials_changed" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(loadTrialRow(db, trialId)?.errorCode).toBe("trial_credentials_changed");
  });

  it("行不是 queued 时永久失败 trial_state_invalid，不改行", async () => {
    const { trialId, task } = queueTrial("pcf_image");
    db.update(providerTrials).set({ state: "running" }).where(eq(providerTrials.id, trialId)).run();
    const thrown = await runProviderTrial(db, task, undefined, {
      fetchImpl: vi.fn() as unknown as typeof fetch,
    }).catch((e) => e);
    expect(thrown).toMatchObject({ code: "trial_state_invalid" });
    expect(thrown.retry).toEqual({ retry: false });
    expect(loadTrialRow(db, trialId)?.state).toBe("running");
  });

  it("取消落 cancelled 并删除半成品文件", async () => {
    const { trialId, task } = queueTrial("pcf_image");
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: [{ url: "https://cdn.test/out.png" }] }),
    ) as unknown as typeof fetch;
    // 下载时用户点了取消：流在写了一半后报中止
    const downloadFetch = vi.fn(async () => {
      controller.abort();
      const stream = new ReadableStream({
        start(streamController) {
          streamController.enqueue(PNG);
          streamController.error(new DOMException("aborted", "AbortError"));
        },
      });
      return new Response(stream, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    await runProviderTrial(db, task, controller.signal, { fetchImpl, downloadFetch });
    expect(loadTrialRow(db, trialId)).toMatchObject({ state: "cancelled", resultRef: null });
    expect(resultFiles()).toEqual([]);
  });

  it("视频成功：提交 + 轮询 + 落文件，请求体不带音频与专属参数", async () => {
    const { trialId, task } = queueTrial("pcf_video");
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ task_id: "t1" });
      }
      expect(String(url)).toContain("/tasks/t1/creations");
      return jsonResponse({ state: "success", creations: [{ url: "https://cdn.test/v.mp4" }] });
    }) as unknown as typeof fetch;
    const downloadFetch = vi.fn(
      async () => new Response("video-bytes", { headers: { "content-type": "video/mp4" } }),
    ) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl, downloadFetch, vendor: noSleep });

    const row = loadTrialRow(db, trialId);
    expect(row).toMatchObject({ state: "succeeded", resultMediaType: "video/mp4" });
    expect(row?.resultRef?.endsWith(".mp4")).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ duration: 2, resolution: "540p", aspect_ratio: "16:9" });
    expect(bodies[0]).not.toHaveProperty("audio");
    expect(bodies[0]).not.toHaveProperty("audio_type");
    expectNoSecret(trialId);
  });

  it("视频 5xx 提交无作业号：记 submission_unknown", async () => {
    const { trialId, task } = queueTrial("pcf_video");
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ message: `down ${SECRET}` }, 502),
    ) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl, vendor: noSleep }).catch(() => {});
    expect(loadTrialRow(db, trialId)?.errorCode).toBe("submission_unknown");
    expectNoSecret(trialId);
  });

  it("视频 4xx 记 provider_rejected", async () => {
    const { trialId, task } = queueTrial("pcf_video");
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ message: `bad ${SECRET}` }, 400),
    ) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl, vendor: noSleep }).catch(() => {});
    expect(loadTrialRow(db, trialId)?.errorCode).toBe("provider_rejected");
    expectNoSecret(trialId);
  });

  it("TTS 成功：音频字节落文件，格式取响应类型", async () => {
    const { trialId, task } = queueTrial("pcf_tts");
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response("audio-bytes", { headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch;
    await runProviderTrial(db, task, undefined, { fetchImpl });
    const row = loadTrialRow(db, trialId);
    expect(row).toMatchObject({ state: "succeeded", resultMediaType: "audio/mpeg" });
    expect(row?.resultRef?.endsWith(".mp3")).toBe(true);
    expect(bodies[0]).toMatchObject({ model: TTS_MODEL, voice: "f_warm_1" });
    expectNoSecret(trialId);
  });
});
