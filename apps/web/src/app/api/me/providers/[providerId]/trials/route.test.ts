/**
 * `/api/me/providers/[providerId]/trials` 与取消路由的契约测试（T-E07-F02-101，设计 D-1212）。
 *
 * 真实 SQLite（`:memory:`）+ 真实命令 + 真实 `TaskCenter`；只打桩登录态。provider 不会被调用：
 * 路由只建行与任务，供应商请求发生在 worker（见 `workers.providerTrial.test.ts`）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, providerConfigs, providerTrials, tasks, users } = await import(
  "@muvka/db"
);
const { TaskCenter } = await import("@muvka/tasks");
const db = createDb(":memory:");
const taskCenter = new TaskCenter(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db, taskCenter }) }));

const { GET, POST } = await import("./route");
const cancelRoute = await import("../../../provider-trials/[trialId]/cancel/route");
const { eq } = await import("drizzle-orm");

const SECRET = "sk-ROUTE-SECRET-9876543210";
const IMAGE_MODEL = "doubao-seedream-4-0-250828";

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "one", passwordHash: "h", locale: "en", createdAt: 1 },
    { id: "usr_2", name: "two", passwordHash: "h", locale: "en", createdAt: 2 },
  ])
  .run();

function resetConnections() {
  db.delete(tasks).run();
  db.delete(providerTrials).run();
  db.delete(providerConfigs).run();
  db.insert(providerConfigs)
    .values([
      {
        id: "pcf_img",
        providerId: "doubao-seedream",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: true,
      },
      {
        id: "pcf_untested",
        providerId: "vidu",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: null,
      },
      {
        id: "pcf_text",
        providerId: "qwen-studio",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: SECRET, baseUrl: "http://qwen.test/v1" },
        lastTestOk: true,
      },
      {
        // 只有系统层行：没有当前用户自己的行
        id: "pcf_system_only",
        providerId: "kling",
        userId: null,
        enabled: true,
        inputValues: { apiKey: SECRET },
        lastTestOk: true,
      },
    ])
    .run();
}

let counter = 0;
function body(overrides: Record<string, unknown> = {}) {
  counter += 1;
  return {
    modelName: IMAGE_MODEL,
    acknowledgedProviderCharge: true,
    requestId: `request-${counter}-padding`,
    ...overrides,
  };
}

function post(providerId: string, payload: unknown) {
  return POST(
    new Request(`http://localhost/api/me/providers/${providerId}/trials`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ providerId }) },
  );
}

function list(providerId: string) {
  return GET(new Request(`http://localhost/api/me/providers/${providerId}/trials`), {
    params: Promise.resolve({ providerId }),
  });
}

function cancel(trialId: string) {
  return cancelRoute.POST(
    new Request(`http://localhost/api/me/provider-trials/${trialId}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    { params: Promise.resolve({ trialId }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  resetConnections();
});

describe("POST /api/me/providers/[providerId]/trials", () => {
  it("未登录返回 401", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await post("doubao-seedream", body())).status).toBe(401);
  });

  it("缺少或非 true 的确认返回 400 trial_confirmation_required，且不建行不建任务", async () => {
    for (const ack of [undefined, false, "true", 1]) {
      const payload = body();
      if (ack === undefined) {
        (payload as Record<string, unknown>).acknowledgedProviderCharge = undefined;
      } else {
        payload.acknowledgedProviderCharge = ack as never;
      }
      const response = await post("doubao-seedream", payload);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "trial_confirmation_required" });
    }
    expect(db.select().from(providerTrials).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("畸形请求体返回 400 invalid_input，含多余字段", async () => {
    for (const payload of [
      body({ modelName: "" }),
      body({ requestId: "short" }),
      body({ prompt: "x".repeat(501) }),
      body({ extra: 1 }),
    ]) {
      const response = await post("doubao-seedream", payload);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
  });

  it("他人 / 系统 / 不存在的连接一律 404", async () => {
    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await post("doubao-seedream", body())).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect((await post("kling", body({ modelName: "kling-3.0" }))).status).toBe(404);
    expect((await post("no-such-provider", body())).status).toBe(404);
    expect(db.select().from(providerTrials).all()).toHaveLength(0);
  });

  it("未通过连接测试返回 409 trial_connection_untested", async () => {
    const response = await post("vidu", body({ modelName: "viduq3-turbo" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "trial_connection_untested" });
  });

  it("文本模型、未声明模型、未启用模型返回 422 trial_model_unsupported", async () => {
    const text = await post("qwen-studio", body({ modelName: "Qwen3.8-27B-FP8" }));
    expect(text.status).toBe(422);
    expect(await text.json()).toEqual({ error: "trial_model_unsupported" });
    const unknown = await post("doubao-seedream", body({ modelName: "no-such-model" }));
    expect(unknown.status).toBe(422);

    db.update(providerConfigs)
      .set({ enabledModels: ["doubao-seedream-5-0-260128"] })
      .where(eq(providerConfigs.id, "pcf_img"))
      .run();
    const disabled = await post("doubao-seedream", body());
    expect(disabled.status).toBe(422);
  });

  it("成功返回 202，任务不重试、归属私有创建域，行里只有指纹哈希", async () => {
    const response = await post("doubao-seedream", body({ prompt: "a red cube" }));
    expect(response.status).toBe(202);
    const result = (await response.json()) as { trialId: string; taskId: string; reused: boolean };
    expect(result.reused).toBe(false);

    const task = db.select().from(tasks).all()[0];
    expect(task).toMatchObject({
      id: result.taskId,
      type: "provider_trial",
      maxRetries: 0,
      projectId: "",
      relatedObject: { kind: "provider_trial", id: result.trialId },
      model: `doubao-seedream::${IMAGE_MODEL}`,
    });
    expect(task?.scopeId).toBeTruthy();

    const trial = db.select().from(providerTrials).all()[0];
    expect(trial).toMatchObject({
      id: result.trialId,
      userId: "usr_1",
      providerConfigId: "pcf_img",
      kind: "image",
      state: "queued",
      taskId: result.taskId,
    });
    expect(trial?.requestParams).toMatchObject({ prompt: "a red cube", size: "1K" });
    expect(JSON.stringify(trial)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("同 requestId 复用同一行与同一任务", async () => {
    const payload = body();
    const first = (await (await post("doubao-seedream", payload)).json()) as {
      trialId: string;
      taskId: string;
    };
    const again = await post("doubao-seedream", payload);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ ...first, reused: true });
    expect(db.select().from(tasks).all()).toHaveLength(1);
    expect(db.select().from(providerTrials).all()).toHaveLength(1);
  });

  it("同连接已有活动试生成时第二个返回 409 trial_active", async () => {
    await post("doubao-seedream", body());
    const second = await post("doubao-seedream", body());
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "trial_active" });
    expect(db.select().from(tasks).all()).toHaveLength(1);
  });
});

describe("GET /api/me/providers/[providerId]/trials", () => {
  it("返回最近的试生成视图，不含指纹与文件引用", async () => {
    await post("doubao-seedream", body());
    const response = await list("doubao-seedream");
    expect(response.status).toBe(200);
    const result = (await response.json()) as { trials: Record<string, unknown>[] };
    expect(result.trials).toHaveLength(1);
    expect(result.trials[0]).toMatchObject({ kind: "image", state: "queued", result: null });
    expect(JSON.stringify(result)).not.toContain("credentialFingerprint");
    expect(JSON.stringify(result)).not.toContain("resultRef");
  });

  it("他人与系统连接按 404 处理", async () => {
    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await list("doubao-seedream")).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect((await list("kling")).status).toBe(404);
  });
});

describe("POST /api/me/provider-trials/[trialId]/cancel", () => {
  it("排队中的试生成取消后任务与行都落 cancelled", async () => {
    const created = (await (await post("doubao-seedream", body())).json()) as {
      trialId: string;
      taskId: string;
    };
    const response = await cancel(created.trialId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: "cancelled" });
    expect(taskCenter.get(created.taskId)?.state).toBe("cancelled");
    expect(
      db.select().from(providerTrials).where(eq(providerTrials.id, created.trialId)).get()?.state,
    ).toBe("cancelled");
  });

  it("已终态返回 409 trial_not_active，非本人返回 404", async () => {
    const created = (await (await post("doubao-seedream", body())).json()) as {
      trialId: string;
    };
    await cancel(created.trialId);
    const again = await cancel(created.trialId);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "trial_not_active" });

    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await cancel(created.trialId)).status).toBe(404);
    expect((await cancel("ptr_missing")).status).toBe(404);
  });
});
