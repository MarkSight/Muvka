import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `GET /api/me/speech/status`（D-809）：识别模型可用性，与识别 worker 同一解析函数、单一口径。
 * 真实 SQLite（`:memory:`）+ 真实路由，只打桩会话；全局 fetch 换成抛错桩，证明只解析、不产生出站请求。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, providerConfigs, users } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { setPersonalModelDefault } = await import("@/lib/server/personalModels");

runMigrations(db);
db.insert(users)
  .values({ id: "usr_1", name: "speaker", passwordHash: "test-only", createdAt: 1 })
  .run();

const fetchSpy = vi.fn(() => {
  throw new Error("outbound request attempted");
});

function enableGenericTranscription(enabled = true): void {
  db.insert(providerConfigs)
    .values({
      id: "pcf_asr",
      providerId: "generic-transcription",
      enabled,
      inputValues: { baseUrl: "http://127.0.0.1:9000/v1" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
}

describe("GET /api/me/speech/status", () => {
  beforeEach(() => {
    db.delete(providerConfigs).run();
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("未登录返回 401", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("没有启用的识别连接时 available=false、reason=no_model", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      transcription: { available: false, reason: "no_model" },
    });
  });

  it("有启用的识别连接时返回解析到的连接名、模型名与响应形状，且不产生出站请求", async () => {
    enableGenericTranscription();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      transcription: {
        available: true,
        providerName: "Generic speech recognition API (self-hosted)",
        modelName: "default",
        responseShape: "text",
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("响应里不带凭证与连接地址", async () => {
    enableGenericTranscription();
    const body = JSON.stringify(await (await GET()).json());
    expect(body).not.toContain("127.0.0.1");
    expect(body).not.toContain("baseUrl");
    expect(body).not.toContain("apiKey");
  });

  it("显式个人默认指向的连接被停用后 available=false，不回退到别的连接", async () => {
    enableGenericTranscription();
    setPersonalModelDefault(db, "usr_1", {
      kind: "transcription",
      providerId: "generic-transcription",
      modelName: "default",
      scope: "system",
    });
    db.update(providerConfigs).set({ enabled: false }).run();
    const response = await GET();
    expect(await response.json()).toEqual({
      transcription: { available: false, reason: "no_model" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
