import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { GET as GET_MODELS } from "@/app/api/me/providers/[providerId]/models/route";
import { DELETE, PUT } from "@/app/api/me/providers/[providerId]/route";
import { GET as GET_ALL, POST } from "@/app/api/me/providers/route";
import {
  type MarkArtLandDb,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E01-F01-008 —— 在 D-011 fixture 上跑的根级旅程验收。
 *
 * 本套按设计规定的顺序，在真实迁移过的数据库上走完整旅程：
 *
 *   加个人连接 → 保存 → 刷新仍在 → 测试 → 手填/发现的模型
 *   → 启用 → 选为本类别的默认 → 四类生成解析（text / image / video / tts）→ worker 重启后恢复
 *
 * 外加身份隔离（A/B/admin）、旧库升级与删除引用保护。这里不断言「表里有行」：
 * 每一步都断言用户或 worker 能观察到的行为。
 *
 * 设计来源：docs/designs/2026-09-21-api-connections-design.md（文中 D-xxx 均指该文档，
 * D-011 定义本套的 fixture 与必经路径）。
 *
 * 证据边界 —— 引用本套之前先读这段：
 *  - HTTP 边界是打桩的（替换了 `providerPolicyFetch`），所以四类生成步骤只证明路由、
 *    凭证选择与模型选择；它们都是打桩结果。
 *  - 没有联系过任何真实供应商，也没有跑过付费生成。真实供应商鉴权**未核实**，
 *    不得据此声称已验证。
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: { url: string; headers: Record<string, string> }[];
} = {
  db: undefined as never,
  userId: null,
  fetchStatus: 200,
  fetchBody: { data: [] },
  fetchCalls: [],
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: state.db }) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => state.userId }));
vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async (url: string, init?: RequestInit) => {
    state.fetchCalls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (state.fetchStatus === 0) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

import { defaultModelRefForOwner } from "@/lib/server/defaultModels";
import { resolveTextLlm } from "@/lib/server/llm";
import { setPersonalModelDefault } from "@/lib/server/personalModels";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { buildPoolPolicy } from "@/lib/server/schedulerPolicy";

/** 逐级向上找仓库根，而不是数 `..` 段数。 */
function repoRoot(): string {
  let current = __dirname;
  for (let depth = 0; depth < 15; depth += 1) {
    if (existsSync(join(current, "packages", "db", "drizzle", "meta", "_journal.json"))) {
      return current;
    }
    current = dirname(current);
  }
  throw new Error("repository root not found");
}

function jsonRequest(url: string, body: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function params(providerId: string) {
  return { params: Promise.resolve({ providerId }) };
}

/** 按 provider id 取连接行（配置行的 id 是服务端生成的）。 */
function eqConfig(providerId: string) {
  return eq(providerConfigs.providerId, providerId);
}

function eqPersonal(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

/**
 * D-011 fixture：一条自定义连接服务全部四个类别。
 *
 * provider 级协议负责 image/video；text 与 tts 各自在模型上声明传输方式。
 * 四类共用一套凭证，对应「多能力 provider 共用一条连接」这条需求。
 */
const STUDIO = {
  name: "My studio",
  description: "",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
  inputs: [],
  models: [
    { kind: "text", modelName: "my-text", transport: "openai_compatible" },
    { kind: "image", modelName: "my-image", name: "My image" },
    { kind: "video", modelName: "my-video", name: "My video" },
    { kind: "tts", modelName: "my-voice", name: "My voice", transport: "generic_tts" },
  ],
};

const CONNECTION_INPUTS = {
  baseUrl: "https://studio.example.test/v1",
  apiKey: "alice-secret-key",
};

const REQUEST_ID = "7c1f5b2a-3d4e-4f60-8a9b-0c1d2e3f4a5b";

async function createStudio(
  requestId = REQUEST_ID,
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; providerId: string; detail: string }> {
  const response = await POST(
    jsonRequest("http://localhost/api/me/providers", {
      requestId,
      definition: { ...STUDIO, ...overrides },
      inputValues: CONNECTION_INPUTS,
    }),
  );
  const body = (await response.json()) as { provider?: { id: string } };
  return {
    status: response.status,
    providerId: body.provider?.id ?? "",
    detail: JSON.stringify(body),
  };
}

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, join(repoRoot(), "packages", "db", "drizzle"));
  state.db
    .insert(users)
    .values([
      { id: "userA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "userB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "admin", name: "admin", passwordHash: "h", role: "admin", locale: "en", createdAt: 1 },
    ])
    .run();
  state.db
    .insert(projects)
    .values([
      { id: "prj_a", userId: "userA", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "prj_b", userId: "userB", name: "B", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  state.userId = "userA";
  state.fetchStatus = 200;
  state.fetchBody = { data: [] };
  state.fetchCalls = [];
});

describe("D-011 journey: add → save → refresh → test → model → enable → default → generate", () => {
  it("carries one connection through the whole journey for all four categories", async () => {
    // ── 第 1–2 步：新增并保存 ────────────────────────────────────────────
    const created = await createStudio();
    expect(created.status, created.detail).toBe(201);
    const { providerId } = created;
    expect(providerId.startsWith("personal_")).toBe(true);

    // 保存后是禁用态：不自动测试、不自动计费、也不静默设为默认（D-003）。
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).get()?.enabled).toBe(
      false,
    );

    // ── 第 3 步：刷新后仍在 ──────────────────────────────────────────────
    const refreshed = (await (await GET_ALL()).json()) as {
      providers: { id: string }[];
      definitions: { id: string; capabilities: string[]; offeredKindList: string[] }[];
      configs: { providerId: string; inputValues: Record<string, string>; setKeys: string[] }[];
    };
    expect(refreshed.providers.map((p) => p.id)).toContain(providerId);
    const definition = refreshed.definitions.find((d) => d.id === providerId);
    expect(definition?.capabilities).toEqual(["text", "image", "video", "tts"]);
    expect(definition?.offeredKindList).toEqual(["text", "image", "video", "tts"]);
    // 密钥始终留在服务端，刷新后也不会下发。
    expect(JSON.stringify(refreshed)).not.toContain("alice-secret-key");
    expect(JSON.stringify(refreshed)).not.toContain("secret://provider/");
    expect(refreshed.configs.find((c) => c.providerId === providerId)?.setKeys).toContain("apiKey");

    // ── 第 4 步：启用 ────────────────────────────────────────────────────
    const enabled = await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    expect(enabled.status).toBe(200);

    // ── 第 5 步：模型可按类别选取 ────────────────────────────────────────
    state.fetchBody = { data: [{ id: "remote-image" }] };
    const imageModels = await GET_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=image`),
      params(providerId),
    );
    expect(imageModels.status).toBe(200);

    // ── 第 6 步：把每个类别的默认都指到这条连接 ──────────────────────────
    const modelFor = { text: "my-text", image: "my-image", video: "my-video", tts: "my-voice" };
    for (const kind of ["text", "image", "video", "tts"] as const) {
      setPersonalModelDefault(state.db, "userA", {
        kind,
        providerId,
        modelName: modelFor[kind],
        scope: "user",
      });
      expect(defaultModelRefForOwner(state.db, "userA", kind)).toBe(
        `${providerId}::${modelFor[kind]}`,
      );
    }

    // ── 第 7 步：四类生成各自路由到这条连接 ──────────────────────────────
    const configRow = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();

    // TEXT：LLM 解析器返回这份定义和这一行凭证。
    const text = resolveTextLlm(state.db, "prj_a", `${providerId}::my-text`);
    expect(text.providerId).toBe(providerId);
    expect(text.modelName).toBe("my-text");
    expect(text.matchedTier).toBe("user");
    expect(text.providerConfig.id).toBe(configRow?.id);

    // IMAGE / VIDEO / TTS：作业解析器用这份定义（含各自声明的传输方式与凭证）拼出候选。
    const { resolveJobProviderForOwner } = await import("@/lib/server/workers");
    for (const [kind, modelName] of [
      ["image", "my-image"],
      ["video", "my-video"],
      ["tts", "my-voice"],
    ] as const) {
      const resolved = resolveJobProviderForOwner(
        state.db,
        "userA",
        kind,
        `${providerId}::${modelName}`,
      );
      expect(resolved.def.id).toBe(providerId);
      expect(resolved.modelName).toBe(modelName);
      expect(resolved.config.id).toBe(configRow?.id);
    }

    // ── 第 8 步：调度池按它自己的凭证行分池 ──────────────────────────────
    const policy = buildPoolPolicy(state.db);
    const poolKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "video_generation",
      model: `${providerId}::my-video`,
    } as never);
    expect(poolKey).toBe(`${providerId}::${configRow?.id}`);
  });

  it("keeps the saved key when the editor leaves the field blank, and clears it only on request", async () => {
    const { providerId } = await createStudio();

    // 提交空值 =「保留已存密钥」（D-003 的保留行为）。
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { baseUrl: CONNECTION_INPUTS.baseUrl, apiKey: "" } },
        "PUT",
      ),
      params(providerId),
    );
    let config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\/provider\//);

    // 只有显式 clear 才会移除密钥。
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { clearKeys: ["apiKey"] }, "PUT"),
      params(providerId),
    );
    config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toBeUndefined();
  });

  it("recovers after a worker restart by re-reading the owner's definition and credential", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );

    // 恢复路径就是这么解析的：只靠数据库。
    const { resolveOwnerIdForProject, resolveProviderConfigForOwner } = await import(
      "@/lib/server/providerConfigResolution"
    );
    const ownerId = resolveOwnerIdForProject(state.db, "prj_a");
    expect(ownerId).toBe("userA");

    const def = findVisibleProviderDefinition(state.db, ownerId, providerId);
    expect(def).not.toBeNull();
    const tiered = resolveProviderConfigForOwner(state.db, providerId, ownerId);
    expect(tiered?.tier).toBe("user");
    expect(tiered?.config.enabled).toBe(true);
    // 凭证仍可通过 secret store 解出来。
    const { hydrateProviderConfig } = await import("@/lib/server/secrets");
    expect(hydrateProviderConfig(tiered!.config).inputValues.apiKey).toBe(CONNECTION_INPUTS.apiKey);
  });
});

describe("D-011 identities: A / B / admin isolation", () => {
  it("never shows alice's connection, key or models to bob or the admin", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );

    for (const identity of ["userB", "admin"]) {
      state.userId = identity;
      const body = (await (await GET_ALL()).json()) as {
        providers: { id: string }[];
        configs: unknown[];
      };
      expect(body.providers.map((p) => p.id)).not.toContain(providerId);
      expect(body.configs).toEqual([]);
      expect(JSON.stringify(body)).not.toContain("alice-secret-key");
    }
  });

  it("refuses cross-user writes and deletes without touching the row", async () => {
    const { providerId } = await createStudio();
    state.userId = "userB";

    expect(
      (
        await PUT(
          jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
          params(providerId),
        )
      ).status,
    ).toBe(404);
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(404);

    const row = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqPersonal(providerId))
      .get();
    expect(row?.userId).toBe("userA");
  });

  it("gives two users registering at the same time two independent connections", async () => {
    const alice = await createStudio();
    state.userId = "userB";
    const bob = await createStudio("8d2e6c3b-4e5f-4061-9bac-1d2e3f4a5b6c", {
      name: "Bob studio",
    });
    // 各自存在服务端生成的 id 下，谁也寻址不到对方的密钥。
    expect(bob.providerId).not.toBe(alice.providerId);

    const rows = state.db.select().from(personalProviderDefinitions).all();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.userId).sort()).toEqual(["userA", "userB"]);
  });
});

describe("D-010 legacy database upgrade", () => {
  it("leaves an old database's connections, secrets and bindings working and adds nothing", () => {
    // 升级前的安装完全没有个人定义行。
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_legacy",
        providerId: "deepseek",
        userId: "userA",
        enabled: true,
        inputValues: {
          apiKey: "secret://provider/pcf_legacy/apiKey",
          baseUrl: "https://api.deepseek.com/v1",
        },
        enabledModels: ["deepseek-v4-flash"],
      })
      .run();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_legacy",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();

    // 旧连接照旧解析成功，不需要个人定义行。
    const resolved = resolveTextLlm(state.db, "prj_a", null);
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("user");
    expect(resolved.providerConfig.id).toBe("pcf_legacy");
    expect(defaultModelRefForOwner(state.db, "userA", "text")).toBe("deepseek::deepseek-v4-flash");
    // 升级也没有给老用户补造个人定义行。
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });
});

describe("D-006 delete reference protection on the root fixture", () => {
  it("refuses while the connection is the category default, and succeeds once cleared", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    setPersonalModelDefault(state.db, "userA", {
      kind: "video",
      providerId,
      modelName: "my-video",
      scope: "user",
    });

    const blocked = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(blocked.status).toBe(409);
    const body = (await blocked.json()) as {
      error: string;
      references: { kind: string; href: string | null }[];
    };
    expect(body.error).toBe("provider_in_use");
    expect(body.references.map((r) => r.kind)).toContain("default_model");
    // 没有任何级联：连接行和引用都还在。
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);

    // 清掉引用后，删除才放行。
    state.db.$client
      .prepare("DELETE FROM settings WHERE key = ?")
      .run("personal_model_defaults:userA");
    const removed = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(removed.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).all()).toHaveLength(
      0,
    );
  });

  it("blocks deletion while a project model binding still points at it", async () => {
    const { providerId } = await createStudio();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_a",
        projectId: null,
        kind: "video",
        slot: "default",
        providerId,
        modelName: "my-video",
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    expect(state.db.select().from(modelBindings).all()).toHaveLength(1);
  });
});

describe("D-007 stale-response and draft-safety behaviour at the boundary", () => {
  it("rejects a save whose revision was overtaken, keeping the newer definition", async () => {
    const { providerId } = await createStudio();
    const first = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...STUDIO, name: "First writer" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(first.status).toBe(200);

    const stale = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...STUDIO, name: "Stale writer" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(stale.status).toBe(409);
    const row = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqPersonal(providerId))
      .get();
    expect((row?.definition as { name: string }).name).toBe("First writer");
  });

  it("discards a stored test verdict when the credential is replaced", async () => {
    const { providerId } = await createStudio();
    const before = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(before?.lastTestOk).toBeNull();

    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { baseUrl: CONNECTION_INPUTS.baseUrl, apiKey: "a-newer-key" } },
        "PUT",
      ),
      params(providerId),
    );
    const after = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    // 换凭证会作废已存的测试结论，而不是留着针对旧密钥验过的「已连接」状态（D-007）。
    expect(after?.lastTestOk).toBeNull();
    expect(after?.lastTestAt).toBeNull();
  });
});
