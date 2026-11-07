import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptionError } from "@muvka/providers";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `POST /api/me/speech/dictations`（D-815）：口述 → 同步识别，不落库、不建任务。
 * 真实 SQLite + 真实路由；会话、provider 解析、规整、探测与识别调用都是替身（不访问真实服务）；
 * Data Root 指到 R: 临时目录，用来验证 `storage/intermediate/speech/` 下不留残余。
 */

const mocks = vi.hoisted(() => {
  const base = process.env.CALLIOPE_TEMP_ROOT ?? process.env.TEMP ?? ".";
  // 必须在导入任何读取 Data Root 的模块之前设置。
  return {
    base,
    currentUserId: vi.fn(),
    resolveProvider: vi.fn(),
    normalizeAudioChunk: vi.fn(),
    transcribeChunk: vi.fn(),
    probeDeliveryMedia: vi.fn(),
    timeoutMs: 10_000,
  };
});

const dataDir = (() => {
  mkdirSync(mocks.base, { recursive: true });
  const dir = mkdtempSync(join(mocks.base, "dictation-route-"));
  process.env.MUVKA_DATA_DIR = dir;
  return dir;
})();

// 超时常量改为按用例取值：只有超时用例压到 50 ms，其余用例给 10 s。
// 全文件统一 50 ms 时，全量并发负载下非超时用例也会撞上超时、返回 504（2026-11-06 submit-merge 复现）。
vi.mock("./contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./contract")>()),
  get DICTATION_REQUEST_TIMEOUT_MS() {
    return mocks.timeoutMs;
  },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/workers", () => ({ resolveJobProviderForOwner: mocks.resolveProvider }));
vi.mock("@/lib/server/speechTranscription", () => ({
  normalizeAudioChunk: mocks.normalizeAudioChunk,
  transcribeChunk: mocks.transcribeChunk,
}));
vi.mock("@/lib/server/deliveryMediaProbe", () => ({
  probeDeliveryMedia: mocks.probeDeliveryMedia,
}));

const { createDb, runMigrations, projects, tasks, users } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { DICTATION_MAX_MS, DICTATION_UPLOAD_MAX_BYTES } = await import("./contract");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "speaker", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();

const speechRoot = join(dataDir, "storage", "intermediate", "speech");
const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0, 0, 0]);

const resolved = {
  def: {
    id: "generic-transcription",
    name: "Generic ASR",
    models: [
      {
        kind: "transcription",
        name: "T",
        modelName: "asr-1",
        responseShape: "text",
        languages: ["zh", "en"],
      },
    ],
  },
  config: {},
  modelName: "asr-1",
};

function request(
  parts: { audio?: Uint8Array | string; projectId?: string; language?: string },
  signal?: AbortSignal,
) {
  const form = new FormData();
  if (parts.audio !== undefined) {
    form.append("audio", new Blob([parts.audio as BlobPart], { type: "audio/webm" }), "voice.webm");
  }
  if (parts.projectId) form.append("projectId", parts.projectId);
  if (parts.language) form.append("language", parts.language);
  return new Request("http://localhost/api/me/speech/dictations", {
    method: "POST",
    body: form,
    ...(signal ? { signal } : {}),
  });
}

const speechDirs = () => (existsSync(speechRoot) ? readdirSync(speechRoot) : []);

beforeEach(() => {
  mocks.timeoutMs = 10_000;
  rmSync(speechRoot, { recursive: true, force: true });
  db.delete(projects).run();
  db.delete(tasks).run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "mine", createdAt: 1, updatedAt: 1 },
      { id: "prj_2", userId: "usr_2", name: "theirs", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  mocks.currentUserId.mockReset().mockResolvedValue("usr_1");
  mocks.resolveProvider.mockReset().mockReturnValue(resolved);
  mocks.probeDeliveryMedia.mockReset().mockResolvedValue({
    status: "available",
    facts: { durationSec: 3.2, audio: { present: true } },
  });
  mocks.normalizeAudioChunk
    .mockReset()
    .mockImplementation(async (input: { outputPath: string }) => {
      writeFileSync(input.outputPath, Buffer.from([1, 2, 3]));
      return 3;
    });
  mocks.transcribeChunk
    .mockReset()
    .mockImplementation(
      async (input: { chunk: { index: number; startMs: number; endMs: number } }) => ({
        ...input.chunk,
        done: true,
        lines: [
          { startMs: 0, endMs: 1000, text: "hello" },
          { startMs: 1000, endMs: 2000, text: "world" },
        ],
      }),
    );
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("POST /api/me/speech/dictations", () => {
  it("未登录 401", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await POST(request({ audio: WEBM }))).status).toBe(401);
  });

  it("成功返回文本，临时目录被删除，不落库不建任务，且指定了合法语言时才发送", async () => {
    const response = await POST(request({ audio: WEBM, language: "zh" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "hello world", language: "zh" });
    expect(speechDirs()).toEqual([]);
    expect(db.select().from(tasks).all()).toEqual([]);
    expect(mocks.transcribeChunk.mock.calls[0]?.[0]).toMatchObject({ language: "zh" });
    // 单块覆盖整段录音，规整输入是写到临时目录里的原始文件。
    const normalize = mocks.normalizeAudioChunk.mock.calls[0]?.[0];
    expect(normalize.chunk).toEqual({ index: 0, startMs: 0, endMs: 3200 });
    expect(normalize.sourcePath).toContain(join("storage", "intermediate", "speech"));
  });

  it("模型未声明的语言被忽略而不是报错", async () => {
    const response = await POST(request({ audio: WEBM, language: "ja" }));
    expect(response.status).toBe(200);
    expect(mocks.transcribeChunk.mock.calls[0]?.[0].language).toBeUndefined();
  });

  it("模型缺 languages 字段时带语言提示不抛错：按无声明处理", async () => {
    // 回归（2026-11-06 桌面冒烟）：generic-transcription 的内置模型未声明 languages，
    // 路由对 `declared.languages` 直接 .includes() 抛 TypeError → 裸 500。
    mocks.resolveProvider.mockReturnValue({
      ...resolved,
      def: {
        ...resolved.def,
        models: [{ kind: "transcription", name: "T", modelName: "asr-1", responseShape: "text" }],
      },
    });
    const response = await POST(request({ audio: WEBM, language: "en" }));
    expect(response.status).toBe(200);
    expect(mocks.transcribeChunk.mock.calls[0]?.[0].language).toBeUndefined();
  });

  it("无识别模型 409 transcription_provider_missing 且不写任何文件", async () => {
    mocks.resolveProvider.mockImplementation(() => {
      throw new Error("No enabled transcription provider");
    });
    const response = await POST(request({ audio: WEBM }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "transcription_provider_missing" });
    expect(existsSync(speechRoot)).toBe(false);
    expect(mocks.probeDeliveryMedia).not.toHaveBeenCalled();
  });

  it("超体积 413 payload_too_large，缺 audio 400", async () => {
    const big = new Uint8Array(DICTATION_UPLOAD_MAX_BYTES + 1);
    big.set(WEBM);
    const response = await POST(request({ audio: big }));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload_too_large" });
    expect((await POST(request({}))).status).toBe(400);
    expect(existsSync(speechRoot)).toBe(false);
  });

  it("判不出容器 415 dictation_unsupported_format，且不留文件", async () => {
    const response = await POST(request({ audio: "this is not audio at all" }));
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: "dictation_unsupported_format" });
    expect(speechDirs()).toEqual([]);
  });

  it("他人项目 404，自己的项目通过", async () => {
    expect((await POST(request({ audio: WEBM, projectId: "prj_2" }))).status).toBe(404);
    expect((await POST(request({ audio: WEBM, projectId: "nope" }))).status).toBe(404);
    expect((await POST(request({ audio: WEBM, projectId: "prj_1" }))).status).toBe(200);
  });

  it("无音频流 422、过短 422、过长 413，且都清掉临时目录", async () => {
    mocks.probeDeliveryMedia.mockResolvedValueOnce({
      status: "available",
      facts: { durationSec: 3, audio: { present: false } },
    });
    let response = await POST(request({ audio: WEBM }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "dictation_no_audio" });

    mocks.probeDeliveryMedia.mockResolvedValueOnce({
      status: "available",
      facts: { durationSec: 0.1, audio: { present: true } },
    });
    response = await POST(request({ audio: WEBM }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "dictation_too_short" });

    mocks.probeDeliveryMedia.mockResolvedValueOnce({
      status: "available",
      facts: { durationSec: (DICTATION_MAX_MS + 2001) / 1000, audio: { present: true } },
    });
    response = await POST(request({ audio: WEBM }));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "dictation_too_long" });
    expect(speechDirs()).toEqual([]);
    expect(mocks.normalizeAudioChunk).not.toHaveBeenCalled();
  });

  it("上游 4xx / 5xx / 响应非法统一映射 502，不透出上游原文", async () => {
    for (const code of [
      "transcription_rejected",
      "transcription_unreachable",
      "transcription_response_invalid",
    ] as const) {
      mocks.transcribeChunk.mockRejectedValueOnce(
        new TranscriptionError(code, "upstream said: secret-token-abc", 400),
      );
      const response = await POST(request({ audio: WEBM }));
      expect(response.status).toBe(502);
      const text = JSON.stringify(await response.json());
      expect(text).toContain(code);
      expect(text).not.toContain("secret-token-abc");
    }
    expect(speechDirs()).toEqual([]);
  });

  it("识别超过超时上限返回 504 transcription_timeout 并清掉目录", async () => {
    mocks.timeoutMs = 50;
    mocks.transcribeChunk.mockImplementation(
      (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );
    const response = await POST(request({ audio: WEBM }));
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "transcription_timeout" });
    expect(speechDirs()).toEqual([]);
  });

  it("客户端中止时中止上游请求并删除目录", async () => {
    const controller = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    mocks.transcribeChunk.mockImplementation(
      (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          upstreamSignal = input.signal;
          controller.abort();
          input.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
          if (input.signal?.aborted)
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }),
    );
    const response = await POST(request({ audio: WEBM }, controller.signal));
    expect(upstreamSignal?.aborted).toBe(true);
    expect(response.status).toBe(499);
    expect(speechDirs()).toEqual([]);
  });

  it("并发两次口述各用独立目录，结束后都清掉", async () => {
    const dirs = new Set<string>();
    mocks.normalizeAudioChunk.mockImplementation(async (input: { outputPath: string }) => {
      dirs.add(join(input.outputPath, ".."));
      writeFileSync(input.outputPath, Buffer.from([1]));
      return 1;
    });
    const [a, b] = await Promise.all([
      POST(request({ audio: WEBM })),
      POST(request({ audio: WEBM })),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(dirs.size).toBe(2);
    expect(speechDirs()).toEqual([]);
  });
});
