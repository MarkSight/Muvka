import { join } from "node:path";
import { GET as GET_ONE_MODELS } from "@/app/api/me/providers/[providerId]/models/route";
import { DELETE, PUT } from "@/app/api/me/providers/[providerId]/route";
import { POST as POST_TEST } from "@/app/api/me/providers/[providerId]/test/route";
import { GET as GET_ALL, POST } from "@/app/api/me/providers/route";
import { effectiveConcurrency } from "@/lib/server/schedulerPolicy";
import {
  type MarkArtLandDb,
  comfyApiFiles,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 个人 provider 的增删改查、连接测试与模型发现（任务 T-E01-F01-004，设计来源 D-003/D-006/D-008/D-010）。
 *
 * 每个用例都是需求点过名的行为：未登录 401、跨用户 404、被引用时 409、同 requestId 重复 POST 幂等、
 * 密钥不出服务端、保存失败不留半截数据。路由直接跑在真实迁移过的 SQLite 上。
 * 打桩范围只有三处：`serverContext`（换成 `state.db`）、`currentUserId`（换成 `state.userId`）与
 * 出线策略 `providerPolicyFetch`（换成读写 `state.fetch*` 的假实现）。`state.fetchStatus = 0` 表示
 * 网络直接失败，回一个 `TypeError`；这张夹具整体在每个用例前重建。
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: number;
} = {
  db: undefined as never,
  userId: null,
  fetchStatus: 200,
  fetchBody: { data: [] },
  fetchCalls: 0,
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: state.db }) }));
// 注册后的后台适配会碰 LLM；这里只验证注册，适配由 comfyAdapt 自己的测试覆盖。
vi.mock("@/lib/server/comfyAdapt", () => ({ adaptComfyWorkflow: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => state.userId }));
vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async () => {
    state.fetchCalls += 1;
    if (state.fetchStatus === 0) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

// 从 apps/web/src/app/api/me/providers 往上七层到仓库根（少一层就会在错误的目录找迁移）。
const DRIZZLE_DIR = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

/** 造一个 JSON 请求；`method` 缺省 POST，PATCH/PUT 显式传。 */
function jsonRequest(url: string, body: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Next.js 动态段的 `params`，路由里是 await 出来的。 */
function params(providerId: string) {
  return { params: Promise.resolve({ providerId }) };
}

// 固定的重试键（uuid 形状），幂等用例靠它复现「同一次提交的两次投递」。
const REQUEST_ID = "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33";

/** 一份最小的合法自定义 provider 声明；各用例只覆盖需要变化的字段。 */
const textDefinition = {
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  endpoints: { submitPath: "/chat", pollPath: "" },
  inputs: [],
  models: [{ kind: "text", modelName: "my-text", name: "My text" }],
};

/**
 * 用 `textDefinition`（可被 `overrides` 覆盖）建一条个人连接，返回状态码与响应体。
 * 默认带上 `baseUrl` 与 `apiKey`，因为多数用例都按「一条配好的连接」起手。
 */
async function createProvider(
  overrides: Record<string, unknown> = {},
  requestId = REQUEST_ID,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await POST(
    jsonRequest("http://localhost/api/me/providers", {
      requestId,
      definition: { ...textDefinition, ...overrides },
      inputValues: {
        baseUrl: "https://custom.example.test/v1",
        apiKey: "sk-personal-secret",
      },
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, DRIZZLE_DIR);
  state.db
    .insert(users)
    .values([
      { id: "uA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "uB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  state.userId = "uA";
  state.fetchStatus = 200;
  state.fetchBody = { data: [] };
  state.fetchCalls = 0;
});

describe("POST /api/me/providers", () => {
  // 回归来源：docs/fixlog/2026-10-01-media-connections.md。
  it.each(["image", "video", "tts"])(
    "regression: %s 模型测试询问远端且无列表时未验证（2026-10-01）",
    async (kind) => {
      const transport =
        kind === "image" ? "openai_image" : kind === "video" ? "generic_async_job" : "generic_tts";
      const created = await createProvider({
        capabilities: [kind],
        transport,
        endpoints: {},
        models: [{ kind, modelName: "media-model" }],
      });
      expect(created.status).toBe(201);
      const providerId = (created.body.provider as { id: string }).id;
      state.fetchBody = { data: [{ id: "media-model" }] };
      const request = () =>
        new Request(
          `http://localhost/api/me/providers/${providerId}/models?kind=${kind}&verify=media-model`,
        );
      const response = await GET_ONE_MODELS(request(), params(providerId));
      const { probe } = await response.json();
      expect(probe.ok).toBe(kind === "video" ? null : true);
      expect(state.fetchCalls).toBe(kind === "video" ? 0 : 1);
      if (kind !== "video") {
        state.fetchBody = { data: [] };
        expect(
          (await (await GET_ONE_MODELS(request(), params(providerId))).json()).probe,
        ).toMatchObject({ ok: false, code: "model_probe_not_found" });
        state.fetchStatus = 401;
        expect(
          (await (await GET_ONE_MODELS(request(), params(providerId))).json()).probe.code,
        ).toBe("model_probe_auth_failed");
        state.fetchStatus = 404;
        expect(
          (await (await GET_ONE_MODELS(request(), params(providerId))).json()).probe.ok,
        ).toBeNull();
      }
      state.userId = "uB";
      expect((await GET_ONE_MODELS(request(), params(providerId))).status).toBe(404);
      state.userId = null;
      expect((await GET_ONE_MODELS(request(), params(providerId))).status).toBe(401);
    },
  );
  it("模型测试拒绝未声明和恶意目标，不发外部请求", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    for (const target of ["missing", "%00", "x".repeat(201)]) {
      const response = await GET_ONE_MODELS(
        new Request(`http://localhost/api/me/providers/x/models?kind=text&verify=${target}`),
        params(providerId),
      );
      expect(response.status).toBe(400);
    }
    expect(state.fetchCalls).toBe(0);
  });
  it("requires a signed-in user", async () => {
    state.userId = null;
    const response = await POST(
      jsonRequest("http://localhost/api/me/providers", { requestId: REQUEST_ID }),
    );
    expect(response.status).toBe(401);
  });

  it("creates the definition and a DISABLED connection with a server-generated personal id", async () => {
    const { status, body } = await createProvider();
    expect(status).toBe(201);
    const providerId = String(body.provider && (body.provider as { id: string }).id);
    expect(providerId.startsWith("personal_")).toBe(true);
    expect(body.revision).toBe(1);
    expect(body.reused).toBe(false);

    const row = state.db.select().from(personalProviderDefinitions).where(eqId(providerId)).get();
    expect(row?.userId).toBe("uA");
    expect(row?.revision).toBe(1);
    expect(row?.requestId).toBe(REQUEST_ID);
    expect(row?.capabilities).toEqual(["text"]);

    const config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.enabled).toBe(false);
    // API key 只以密钥引用形式存在连接行里，绝不落进定义 JSON。
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\/provider\//);
    expect(JSON.stringify(row?.definition)).not.toContain("sk-personal-secret");
  });

  it("never returns the key material or the stored secret reference to the client", async () => {
    const { body } = await createProvider();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("sk-personal-secret");
    expect(serialized).not.toContain("secret://provider/");
    const config = body.config as { inputValues: Record<string, string>; setKeys: string[] };
    expect(config.inputValues.apiKey).toBe("•••");
    // 非敏感字段原样回显，表单才能接着编辑。
    expect(config.inputValues.baseUrl).toBe("https://custom.example.test/v1");
    expect(config.setKeys).toContain("apiKey");
  });

  it("is idempotent for the same requestId + same body, and conflicts on a different body", async () => {
    const first = await createProvider();
    const firstId = (first.body.provider as { id: string }).id;

    // 同重试键 + 同 body：回原来那行，不建第二条连接。
    const retry = await createProvider();
    expect(retry.status).toBe(200);
    expect(retry.body.reused).toBe(true);
    expect((retry.body.provider as { id: string }).id).toBe(firstId);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
    expect(state.db.select().from(providerConfigs).all()).toHaveLength(1);

    // 同重试键 + 不同 body：冲突，什么都不写。
    const conflict = await createProvider({ name: "A different form" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("request_conflict");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
  });

  it("rejects a protocol that cannot serve a declared capability", async () => {
    const response = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: { ...textDefinition, capabilities: ["video"], transport: "openai_compatible" },
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("unsupported_transport_kind");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("rejects unknown fields and bad URLs without creating anything", async () => {
    const unknownField = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: textDefinition,
        userId: "uB",
      }),
    );
    expect(unknownField.status).toBe(400);

    const badUrl = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: textDefinition,
        inputValues: { baseUrl: "javascript:alert(1)" },
      }),
    );
    expect(badUrl.status).toBe(400);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("saves a zero-model draft, then refuses a cross-category duplicate model id", async () => {
    // 没配模型的连接是合法且可修复的状态（D-002/D-003）……
    const draft = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: { ...textDefinition, models: [] },
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(draft.status).toBe(201);
    const draftId = ((await draft.json()) as { provider: { id: string } }).provider.id;
    // ……只是在注册模型之前，这一类里它什么都提供不了。
    const listed = (await (await GET_ALL()).json()) as {
      definitions: { id: string; capabilities: string[]; offeredKindList: string[] }[];
    };
    const draftRow = listed.definitions.find((d) => d.id === draftId);
    expect(draftRow?.capabilities).toEqual(["text"]);
    expect(draftRow?.offeredKindList).toEqual([]);

    // 先有一条带名字的文本连接，再来一条挂在别的能力下、却声明同一个 model id 的连接：
    // 只写模型名就会指代不清，所以直接拒绝（D-002）。
    const named = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: "10000000-0000-4000-8000-000000000002",
        definition: textDefinition,
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(named.status).toBe(201);

    const duplicate = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: "10000000-0000-4000-8000-000000000001",
        definition: {
          name: "My image service",
          capabilities: ["image"],
          transport: "openai_image",
          models: [{ kind: "image", modelName: "my-text", name: "Same id" }],
        },
        inputValues: { baseUrl: "https://images.example.test/v1" },
      }),
    );
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()) as { error: string }).toMatchObject({
      error: "provider_in_use",
    });
    // 被拒的那条连接没有留下任何行：库里仍然只有两条。
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(2);
  });
});

describe("GET /api/me/providers", () => {
  it("lists built-ins plus the caller's own definitions with origin metadata", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await GET_ALL();
    const body = (await response.json()) as {
      providers: { id: string }[];
      definitions: {
        id: string;
        origin: string;
        capabilities: string[];
        offeredKindList: string[];
        revision: number | null;
      }[];
      configs: { providerId: string; inputValues: Record<string, string> }[];
    };
    expect(body.providers.map((p) => p.id)).toContain(providerId);
    const personal = body.definitions.find((d) => d.id === providerId);
    expect(personal).toMatchObject({
      origin: "personal",
      capabilities: ["text"],
      offeredKindList: ["text"],
      revision: 1,
    });
    expect(body.definitions.find((d) => d.id === "deepseek")?.origin).toBe("builtin");
    expect(JSON.stringify(body)).not.toContain("sk-personal-secret");
    expect(JSON.stringify(body)).not.toContain("secret://provider/");
  });

  it("never lists another user's definition or credential", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    state.userId = "uB";
    const response = await GET_ALL();
    const body = (await response.json()) as {
      providers: { id: string }[];
      configs: unknown[];
    };
    expect(body.providers.map((p) => p.id)).not.toContain(providerId);
    expect(body.configs).toEqual([]);
  });

  it("requires a signed-in user", async () => {
    state.userId = null;
    expect((await GET_ALL()).status).toBe(401);
  });
});

describe("PUT /api/me/providers/[providerId]", () => {
  it("updates a personal definition under an optimistic lock and bumps the revision", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        {
          expectedRevision: 1,
          definition: { ...textDefinition, name: "Renamed service" },
        },
        "PUT",
      ),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { revision: number; provider: { name: string } };
    expect(body.revision).toBe(2);
    expect(body.provider.name).toBe("Renamed service");
  });

  it("requires expectedRevision when the declaration is edited", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { definition: { ...textDefinition, name: "No lock" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(response.status).toBe(400);
    const stored = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqId(providerId))
      .get();
    expect((stored?.definition as { name: string }).name).toBe("My text service");
  });

  it("rejects a stale revision with 409 and writes nothing", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    // 编辑者一先保存，修订号推到 2。
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...textDefinition, name: "Editor one" } },
        "PUT",
      ),
      params(providerId),
    );
    // 编辑者二手里还是修订号 1，属于过期写入。
    const stale = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...textDefinition, name: "Editor two" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(stale.status).toBe(409);
    const body = (await stale.json()) as { error: string; currentRevision: number };
    expect(body.error).toBe("revision_conflict");
    expect(body.currentRevision).toBe(2);

    const stored = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqId(providerId))
      .get();
    expect((stored?.definition as { name: string }).name).toBe("Editor one");
    expect(stored?.revision).toBe(2);
  });

  it("keeps the saved key when the submitted value is blank, and clears it on request", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { enabled: true, inputValues: { baseUrl: "https://custom.example.test/v1", apiKey: "" } },
        "PUT",
      ),
      params(providerId),
    );
    let config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\//);
    expect(config?.enabled).toBe(true);

    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { clearKeys: ["apiKey"] }, "PUT"),
      params(providerId),
    );
    config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toBeUndefined();
  });

  it("404s an unknown id and another user's id without mutating anything", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const before = state.db.select().from(personalProviderDefinitions).all();

    expect(
      (
        await PUT(
          jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
          params("personal_ghost"),
        )
      ).status,
    ).toBe(404);

    state.userId = "uB";
    const crossUser = await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    expect(crossUser.status).toBe(404);
    state.userId = "uA";
    expect(state.db.select().from(personalProviderDefinitions).all()).toEqual(before);
  });

  it("still accepts the original built-in body and never deletes a built-in definition", async () => {
    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { enabled: true, inputValues: { apiKey: "sk-builtin" } },
        "PUT",
      ),
      params("deepseek"),
    );
    expect(response.status).toBe(200);
    // 内置 id 不会因此多出一条个人定义行。
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    const config = state.db.select().from(providerConfigs).where(eqConfig("deepseek")).get();
    expect(config?.userId).toBe("uA");
    expect(config?.enabled).toBe(true);
    const builtin = state.db.select().from(personalProviderDefinitions).all();
    expect(builtin).toHaveLength(0);
    expect(BUILTIN_PROVIDERS.some((def) => def.id === "deepseek")).toBe(true);
  });

  it("returns the masked config from a built-in PUT so the form can drop the plaintext", async () => {
    // 与个人路径对称的响应契约：设置页保存成功后用 config.inputValues 把表单里的明文
    // 重置成掩码；缺了它凭证 dirty 永远卡 true，「测试连接」保存后仍然被禁。
    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { apiKey: "sk-builtin" } },
        "PUT",
      ),
      params("deepseek"),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      config: { inputValues: Record<string, string>; setKeys: string[] } | null;
    };
    expect(body.config).not.toBeNull();
    expect(body.config?.inputValues.apiKey).toBe("•••");
    expect(JSON.stringify(body.config)).not.toContain("sk-builtin");
    expect(body.config?.setKeys).toContain("apiKey");
  });
});

describe("PUT /api/me/providers/[providerId] concurrency (F-070)", () => {
  const putConcurrency = (providerId: string, body: Record<string, unknown>) =>
    PUT(jsonRequest("http://localhost/api/me/providers/x", body, "PUT"), params(providerId));

  it("内置连接：个人 PUT concurrency 只写自己的行，并生效于调度池", async () => {
    // 他人已有同 provider 的行：不得被改动。
    state.db
      .insert(providerConfigs)
      .values({
        id: "cfg_b",
        providerId: "deepseek",
        userId: "uB",
        enabled: true,
        concurrency: 7,
        rateLimitPerMin: null,
        inputValues: { apiKey: "b-key" },
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();

    const response = await putConcurrency("deepseek", {
      inputValues: { apiKey: "sk-a" },
      concurrency: 4,
    });
    expect(response.status).toBe(200);
    const mine = state.db.select().from(providerConfigs).where(eqConfig("deepseek")).get();
    expect(mine?.concurrency).toBe(4);
    expect(effectiveConcurrency(state.db, `deepseek::${mine?.id}`)).toBe(4);
    const theirs = state.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.id, "cfg_b"))
      .get();
    expect(theirs?.concurrency).toBe(7);
    expect(effectiveConcurrency(state.db, "deepseek::cfg_b")).toBe(7);

    // null 清掉覆盖，回落到 provider 默认。
    const cleared = await putConcurrency("deepseek", { concurrency: null });
    expect(cleared.status).toBe(200);
    const after = state.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.id, mine!.id))
      .get();
    expect(after?.concurrency).toBeNull();
    const def = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    expect(effectiveConcurrency(state.db, `deepseek::${mine?.id}`)).toBe(def.defaultConcurrency);
  });

  it("个人定义连接同样可调并发", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const response = await putConcurrency(providerId, { concurrency: 3 });
    expect(response.status).toBe(200);
    const config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.concurrency).toBe(3);
    expect(config?.userId).toBe("uA");
  });

  it("拒绝 0、负数、小数与超上限", async () => {
    for (const value of [0, -1, 1.5, 65, "3"]) {
      const response = await putConcurrency("deepseek", { concurrency: value });
      expect(response.status).toBe(400);
    }
    expect(state.db.select().from(providerConfigs).all()).toHaveLength(0);
  });

  it("不能借此写他人的个人连接", async () => {
    state.userId = "uB";
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.userId = "uA";
    const response = await putConcurrency(providerId, { concurrency: 9 });
    expect(response.status).toBe(404);
    const row = state.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, providerId))
      .get();
    expect(row?.userId).toBe("uB");
    expect(row?.concurrency).toBeNull();
  });
});

describe("ComfyUI 连接首次启用时注册内置 studio 工作流（F-046）", () => {
  const enable = (providerId: string, body: Record<string, unknown>) =>
    PUT(jsonRequest("http://localhost/api/me/providers/x", body, "PUT"), params(providerId));
  const studioIds = () =>
    Object.entries(COMFYUI_LOCAL_WORKFLOW_IDS)
      .filter(([key]) => key.startsWith("studio"))
      .map(([, id]) => id)
      .sort();

  // 回归来源：docs/fixlog/2026-10-07-home-connected-models.md。
  it("regression: 已启用连接只保存地址也补齐当前图片视频工作流（2026-10-07）", async () => {
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_old_comfy",
        providerId: "comfyui",
        userId: state.userId,
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:8188" },
      })
      .run();
    const response = await enable("comfyui", { inputValues: { baseUrl: "http://127.0.0.1:8188" } });
    expect(response.status).toBe(200);
    expect(
      state.db
        .select()
        .from(comfyApiFiles)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(studioIds());
  });

  it("启用 comfyui 后空库注册 9 个 studio 工作流；重复启用不增行", async () => {
    expect(state.db.select().from(comfyApiFiles).all()).toHaveLength(0);
    const first = await enable("comfyui", { enabled: true });
    expect(first.status).toBe(200);
    expect(
      state.db
        .select()
        .from(comfyApiFiles)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(studioIds());

    await enable("comfyui", { enabled: false });
    await enable("comfyui", { enabled: true });
    expect(state.db.select().from(comfyApiFiles).all()).toHaveLength(9);
    expect(
      state.db
        .select()
        .from(comfyApiFiles)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(studioIds());
  });

  it("只在启用时注册：保存地址或停用不触发；非 ComfyUI 连接不触发", async () => {
    await enable("comfyui", { inputValues: { baseUrl: "http://127.0.0.1:8188" } });
    await enable("comfyui", { enabled: false });
    await enable("deepseek", { enabled: true, inputValues: { apiKey: "k" } });
    expect(state.db.select().from(comfyApiFiles).all()).toHaveLength(0);
  });
});

describe("DELETE /api/me/providers/[providerId]", () => {
  it("clears a built-in personal connection idempotently", async () => {
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { apiKey: "sk-x" } },
        "PUT",
      ),
      params("deepseek"),
    );
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(204);
    expect(state.db.select().from(providerConfigs).where(eqConfig("deepseek")).all()).toHaveLength(
      0,
    );
    // 删一条本来就不存在的连接同样是 204，删除是幂等的。
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(204);
    // 内置定义本身不受影响：删的只是这条个人连接。
    expect(BUILTIN_PROVIDERS.some((def) => def.id === "deepseek")).toBe(true);
  });

  it("removes an unreferenced personal definition together with its connection", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).all()).toHaveLength(
      0,
    );
  });

  // 回归来源：docs/fixlog/2026-10-05-personal-model-delete.md。
  it("regression: 真实删除路由的204应在客户端成功且刷新后消失（2026-10-05）", async () => {
    const { requestJson } = await import("@/lib/api");
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)),
      ),
    );
    try {
      await expect(
        requestJson<null>(`/api/me/providers/${providerId}`, { method: "DELETE" }),
      ).resolves.toEqual({ ok: true, data: null });
      const list = await GET_ALL();
      const body = await list.json();
      expect(body.providers.some((provider: { id: string }) => provider.id === providerId)).toBe(
        false,
      );
      expect(
        state.db.select().from(providerConfigs).where(eqConfig(providerId)).all(),
      ).toHaveLength(0);
      // 响应丢失后的重试仍沿用服务端幂等204。
      await expect(
        requestJson<null>(`/api/me/providers/${providerId}`, { method: "DELETE" }),
      ).resolves.toEqual({ ok: true, data: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("blocks deletion while the definition is still referenced, with an actionable summary", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_a",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId,
        modelName: "my-text",
      })
      .run();
    state.db
      .insert(settings)
      .values({
        key: "personal_model_defaults:uA",
        value: JSON.stringify({ text: { providerId, modelName: "my-text", scope: "user" } }),
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: string;
      references: { kind: string; href: string | null }[];
    };
    expect(body.error).toBe("provider_in_use");
    expect(body.references.map((r) => r.kind).sort()).toEqual(["default_model", "project_binding"]);
    expect(body.references.every((r) => r.href !== undefined)).toBe(true);
    // 没有任何级联：定义行与那些引用都还在，用户得先去清理引用。
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
    expect(state.db.select().from(modelBindings).all()).toHaveLength(1);
  });

  it("blocks deletion while an active task still pins the connection", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const { tasks } = await import("@markartland/db");
    const { projects } = await import("@markartland/db");
    state.db
      .insert(projects)
      .values({ id: "prj_a", userId: "uA", name: "P", createdAt: 1, updatedAt: 1 })
      .run();
    state.db
      .insert(tasks)
      .values({
        id: "tsk_a",
        projectId: "prj_a",
        type: "image_generation",
        state: "queued",
        model: `${providerId}::my-text`,
        payload: {},
        createdAt: 1,
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { references: { kind: string }[] };
    expect(body.references.map((r) => r.kind)).toContain("active_task");
  });

  it("does not count a FAILED task as a blocking reference", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const { tasks } = await import("@markartland/db");
    const { projects } = await import("@markartland/db");
    state.db
      .insert(projects)
      .values({ id: "prj_a", userId: "uA", name: "P", createdAt: 1, updatedAt: 1 })
      .run();
    state.db
      .insert(tasks)
      .values({
        id: "tsk_failed",
        projectId: "prj_a",
        type: "story_bible_generation",
        state: "failed",
        model: `${providerId}::my-text`,
        payload: {},
        createdAt: 1,
      })
      .run();

    // 失败行是终态：调度器不会再派发它，重启恢复也不会接着跑。唯一出路是用户显式重试，
    // 而文本任务重试时会重新解析「当前」默认模型——所以一条墓碑任务不该永久挡住删除连接
    // （任务没有删除入口，挡着就再也解不开了）。
    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("404s another user's definition and 204s an already-removed one", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    state.userId = "uB";
    const crossUser = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(crossUser.status).toBe(404);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);

    state.userId = "uA";
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(204);
    // 重复删自己那条已经不存在的对象：无副作用，仍是 204。
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(204);
  });

  it("requires a signed-in user", async () => {
    state.userId = null;
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(401);
  });
});

describe("connection test", () => {
  // 模型行的测试按钮跑的就是这条路由：对着已保存的凭证真发一次探针，结论写回连接行
  // （docs/designs/2026-10-07-模型行整体连接测试.md）。
  it("tests the saved version and records the verdict", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.fetchStatus = 200;

    const response = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.lastTestAt).not.toBeNull();
  });

  it("reports not_configured when the connection row is missing", async () => {
    const response = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params("personal_ghost"),
    );
    expect(response.status).toBe(404);

    // 内置 provider 可见但用户还没配过：这是「可诊断的状态」，回 400 而不是 404。
    const builtin = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params("deepseek"),
    );
    expect(builtin.status).toBe(400);
    expect(((await builtin.json()) as { error: string }).error).toBe("not_configured");
  });
});

describe("model discovery", () => {
  it("400s a category the definition does not declare instead of returning an empty list", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const response = await GET_ONE_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=video`),
      params(providerId),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("unsupported_kind");
  });

  it("discovers models for a personal definition using its own endpoint", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.fetchBody = { data: [{ id: "discovered-model" }] };

    const response = await GET_ONE_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=text`),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { models: { modelName: string }[]; revision: string };
    expect(body.models.map((m) => m.modelName)).toContain("discovered-model");
    expect(state.fetchCalls).toBeGreaterThan(0);
    // 修订令牌把缓存项钉在这个定义版本上（`<providerId>@<revision>`）。
    expect(body.revision.startsWith(`${providerId}@`)).toBe(true);
  });

  it("404s a definition this user cannot see", async () => {
    const response = await GET_ONE_MODELS(
      new Request("http://localhost/api/me/providers/personal_ghost/models?kind=text"),
      params("personal_ghost"),
    );
    expect(response.status).toBe(404);
  });
});

/** 按定义 id 查个人定义行。 */
function eqId(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

/** 按 providerId + 固定用户 uA 查连接行；跨用户用例会把 `state.userId` 改成 uB 再断言查不到。 */
function eqConfig(providerId: string) {
  return and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, "uA"));
}
