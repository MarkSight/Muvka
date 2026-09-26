import { join } from "node:path";
import { GET as GET_CATALOG } from "@/app/api/me/catalog/route";
import {
  type MarkArtLandDb,
  createDb,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import {
  type PersonalProviderDefinitionInput,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E01-F01-005：模型目录、按 kind 的默认模型与发现缓存接到统一定义解析器（D-004 / D-005 / D-007）。
 *
 * 验收问题不是「有没有设置表单」，而是「用户自己登记的模型是否真的进到选择器，不支持的能力会不会
 * 被谎报成支持」。这些用例锁定：
 *  - 四类自定义模型各自出现在对应的选择器里；
 *  - 没有发现端点的模型也能手动登记并可选；
 *  - 换用户或换 key 不会复用上一次的列表；
 *  - 改定义会让缓存列表失效。
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: string[];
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
  providerPolicyFetch: (async (url: string) => {
    state.fetchCalls.push(String(url));
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

const DRIZZLE_DIR = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

interface CatalogBody {
  models: {
    providerId: string;
    modelName: string;
    kind: string;
    tier: string;
    source: string;
    manual?: boolean;
  }[];
  providerErrors: { providerId: string; error: string }[];
}

function definePersonal(input: PersonalProviderDefinitionInput, id: string, userId: string) {
  const definition = buildPersonalProviderDefinition(input, id);
  state.db
    .insert(personalProviderDefinitions)
    .values({
      id,
      userId,
      definition: definition as unknown as Record<string, unknown>,
      capabilities: input.capabilities,
      revision: 1,
      requestId: `req-${id}`,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return definition;
}

function connect(id: string, baseUrl: string, enabledModels: string[] = [], userId = "uA") {
  state.db
    .insert(providerConfigs)
    .values({
      id: `pcf-${id}`,
      providerId: id,
      userId,
      enabled: true,
      inputValues: { apiKey: "k", baseUrl },
      enabledModels,
    })
    .run();
}

const fourKindInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My studio",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  models: [
    { kind: "image", modelName: "my-image" },
    { kind: "video", modelName: "my-video" },
  ],
});

/**
 * 文本连接。现有协议适配器里只有 `openai_compatible` 有远端 `/models` 发现端点，
 * 其他 transport 都退回到自己声明的静态模型；所以下面发现缓存的用例必须用这种形状
 * 才能触发真实的远端拉取。
 */
const textInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  models: [{ kind: "text", modelName: "my-text" }],
});

/** 声明两个文本模型，白名单才能只勾中其中一个。 */
const twoTextInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  models: [
    { kind: "text", modelName: "my-text" },
    { kind: "text", modelName: "my-text-2" },
  ],
});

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
  state.fetchCalls = [];
});

async function catalog(kind?: string): Promise<CatalogBody> {
  const url = kind
    ? `http://localhost/api/me/catalog?kind=${kind}`
    : "http://localhost/api/me/catalog";
  return (await (await GET_CATALOG(new Request(url))).json()) as CatalogBody;
}

describe("catalog includes the user's own definitions", () => {
  it("lists a custom model under each category its definition declares", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    const body = await catalog();
    const ids = body.models.map((m) => `${m.providerId}/${m.kind}/${m.modelName}`);
    expect(ids).toContain("personal_studio/image/my-image");
    expect(ids).toContain("personal_studio/video/my-video");
    // 个人连接不由平台定价。
    for (const model of body.models.filter((m) => m.providerId === "personal_studio")) {
      expect(model.tier).toBe("user");
    }
  });

  it("filters by kind so a category never leaks another category's models", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    expect((await catalog("image")).models.some((m) => m.kind === "image")).toBe(true);
    expect((await catalog("video")).models.some((m) => m.kind === "video")).toBe(true);
    // 声明了文本类但还没有模型，所以不贡献任何条目。
    const text = await catalog("text");
    expect(text.models.filter((m) => m.providerId === "personal_studio")).toEqual([]);
  });

  it("keeps a hand-registered model selectable when the endpoint has no discovery API", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    // `generic_async_job` 根本没有 `/models` 端点，连接只报告定义里声明的东西。
    // 手动登记正是为这种情况准备的：模型仍然可选。
    connect("personal_studio", "https://studio.example.test/v1", ["my-image"]);

    const body = await catalog("image");
    const manual = body.models.find(
      (m) => m.providerId === "personal_studio" && m.modelName === "my-image",
    );
    expect(manual?.manual).toBe(true);
    expect(manual?.source).toBe("static");
    // 没有发现能力的 transport 连远端调用都不会发起，对应的期望项也不记为失败。
    expect(body.providerErrors.some((e) => e.providerId === "personal_studio")).toBe(false);
  });

  it("reports a discovery failure for an OpenAI-compatible connection without hiding its models", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1", ["my-text"]);
    state.fetchStatus = 401;
    state.fetchBody = { error: "unauthorized" };

    const body = await catalog("text");
    expect(body.providerErrors).toEqual([
      { providerId: "personal_text", error: "discovery_auth_failed", detail: "HTTP 401" },
    ]);
    // 探测失败，但声明的模型仍然提供。
    expect(body.models.some((m) => m.providerId === "personal_text" && m.manual === true)).toBe(
      true,
    );
  });

  it("never attributes a hand-registered name to a kind the definition does not declare", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    // 同一个裸模型名被启用，但只有 `image` 声明了它。
    connect("personal_studio", "https://studio.example.test/v1", ["my-image"]);

    const video = await catalog("video");
    expect(video.models.some((m) => m.providerId === "personal_studio" && m.manual === true)).toBe(
      false,
    );
  });

  it("treats an empty whitelist as every declared model enabled (registry agreement)", async () => {
    definePersonal(textInput, "personal_text", "uA");
    // 没有动过任何单模型开关，`enabledModels` 仍为空 ——
    // `ProviderRegistry.enabledModels` 把这种状态读作「全部模型可用」。
    connect("personal_text", "https://text.example.test/v1");
    state.fetchStatus = 401;
    state.fetchBody = { error: "unauthorized" };

    const body = await catalog("text");
    // 发现失败，但声明的模型依然可选：选择器必须与生成路径一致 ——
    // 空白名单下生成路径服务所有已声明模型。
    expect(
      body.models.some(
        (m) => m.providerId === "personal_text" && m.modelName === "my-text" && m.manual === true,
      ),
    ).toBe(true);
  });

  it("keeps the picker in agreement with the whitelist on discovered listings", async () => {
    definePersonal(twoTextInput, "personal_text", "uA");
    // my-text 被关掉了：白名单里只有 my-text-2。
    connect("personal_text", "https://text.example.test/v1", ["my-text-2"]);
    state.fetchBody = { data: [{ id: "my-text" }, { id: "my-text-2" }] };

    const body = await catalog("text");
    const names = body.models
      .filter((m) => m.providerId === "personal_text")
      .map((m) => m.modelName);
    // 远端列表不得提供被单模型开关停用的模型，无论作为远端条目还是手动条目。
    expect(names).toContain("my-text-2");
    expect(names).not.toContain("my-text");
  });

  it("does not leak one user's definitions into another user's catalog", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    state.userId = "uB";
    const body = await catalog();
    expect(body.models.some((m) => m.providerId === "personal_studio")).toBe(false);
  });

  it("omits the definition entirely while its connection is disabled", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf-personal_studio",
        providerId: "personal_studio",
        userId: "uA",
        enabled: false,
        inputValues: { apiKey: "k", baseUrl: "https://studio.example.test/v1" },
        enabledModels: [],
      })
      .run();

    const body = await catalog();
    expect(body.models.some((m) => m.providerId === "personal_studio")).toBe(false);
  });
});

/** 真正打到测试端点的远端 `/models` 探测次数。 */
function discoverCallsFor(): number {
  return state.fetchCalls.filter((url) => url.includes("text.example.test")).length;
}

describe("discovery cache isolation (D-007)", () => {
  it("reuses a cached listing within one user, and re-fetches for a different user", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();
    expect(afterFirst).toBeGreaterThan(0);
    await catalog("text");
    expect(discoverCallsFor()).toBe(afterFirst);

    // 第二个用户即使连着同一个端点，也不能读到第一个用户的缓存列表。
    definePersonal(textInput, "personal_text_b", "uB");
    connect("personal_text_b", "https://text.example.test/v1", [], "uB");
    state.userId = "uB";
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("lands on a cold key when the definition is edited", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();

    // 改定义会推高 revision，缓存列表不得被算到新的模型集合上。
    state.db
      .update(personalProviderDefinitions)
      .set({ revision: 2 })
      .where(eqPersonal("personal_text"))
      .run();
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("lands on a cold key when the credential changes", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();
    state.db
      .update(providerConfigs)
      .set({ inputValues: { apiKey: "different-key", baseUrl: "https://text.example.test/v1" } })
      .where(eqConfig("pcf-personal_text"))
      .run();
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("never stores a credential value in the cache row", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const rows = state.db.select().from(settings).all();
    const discovery = rows.filter((row) => row.key.startsWith("model_discovery:"));
    expect(discovery.length).toBeGreaterThan(0);
    // key 上是 sha256 指纹、行里是列表，两者都不得含明文凭证。
    expect(discovery[0]?.key).not.toContain("k");
    expect(JSON.stringify(rows)).not.toContain("different-key");
  });
});

function eqPersonal(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

function eqConfig(id: string) {
  return eq(providerConfigs.id, id);
}
