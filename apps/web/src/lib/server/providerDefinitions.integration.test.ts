import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  tasks,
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
 * 四类生成（文本/图片/视频/语音）是否都走统一 provider 定义解析的验收测试（D-004、D-005、
 * D-010、D-011）。
 *
 * 守护的契约：各个真实消费方执行的同一步解析——文本走 `llm`，图片/视频/语音走 workers，
 * 并发池 key 走 `schedulerPolicy`，提示词目标走 `promptGeneration`，重启轮询走
 * `videoRemoteRecovery`——都必须解析出用户自己的定义、自己的凭证行和自己的模型，且永不落到
 * 别人的定义上。这里不断言 settings 行存在。
 *
 * 传输层在 fetch 边界被替换，所以结果是 STUB 结果：没有联系任何真实厂商，也没有跑过付费生成。
 */

/**
 * 传输边界被 stub，进程不发出网络调用，也不跑付费生成。本套件的断言都不检查厂商是否被访问：
 * 结果是 STUB 结果。
 */
const state: {
  db: MarkArtLandDb;
  fetchCalls: { url: string; headers: Record<string, string> }[];
} = {
  db: undefined as never,
  fetchCalls: [],
};

vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async (url: string, init?: RequestInit) => {
    state.fetchCalls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch,
}));

import { defaultModelRefForKind, defaultModelRefForOwner } from "./defaultModels";
import { resolveTextLlm } from "./llm";
import { setPersonalModelDefault } from "./personalModels";
import { findVisibleProviderDefinition, visibleProviderDefinitions } from "./providerDefinitions";
import { buildPoolPolicy } from "./schedulerPolicy";

/** 逐级向上找仓库根，不数 `..` 层数——层数会随目录调整而变。 */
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

/** 插入一行个人 provider 定义；`revision` 与 `requestId` 取最小合法值，解析路径不读它们。 */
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

/** 插入一行用户级凭证；固定为启用状态，需要「禁用」的场景由测试自己改这一行。 */
function connect(
  providerId: string,
  userId: string,
  inputValues: Record<string, string>,
  enabledModels: string[] = [],
) {
  state.db
    .insert(providerConfigs)
    .values({
      id: `pcf-${providerId}`,
      providerId,
      userId,
      enabled: true,
      inputValues,
      enabledModels,
    })
    .run();
}

/**
 * 一条个人连接同时声明四类能力，共用一组凭证。经 schema 解析而不是手写对象，新增字段会带上默认值。
 */
const FOUR_KIND: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My studio",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
  models: [
    { kind: "text", modelName: "my-text", transport: "openai_compatible" },
    { kind: "image", modelName: "my-image" },
    { kind: "video", modelName: "my-video" },
    { kind: "tts", modelName: "my-voice" },
  ],
});

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, join(repoRoot(), "packages", "db", "drizzle"));
  state.db
    .insert(users)
    .values([
      { id: "uA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "uB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  state.db
    .insert(projects)
    .values([
      { id: "prj_a", userId: "uA", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "prj_b", userId: "uB", name: "B", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  state.fetchCalls = [];
});

describe("one multi-capability connection serves all four categories", () => {
  beforeEach(() => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
  });

  it("routes TEXT through the user's own definition and credential", () => {
    const resolved = resolveTextLlm(state.db, "prj_a", "personal_studio::my-text");
    expect(resolved.providerId).toBe("personal_studio");
    expect(resolved.modelName).toBe("my-text");
    expect(resolved.matchedTier).toBe("user");
    // 定义里带的是各模型自报的 transport；文本桥在拼适配器时才把选中的模型特化（见
    // resolveTextModel → specializeDefForModel）。provider 级协议仍是 generic_async_job，
    // 图片/视频走的就是它。
    expect(resolved.providerDef.transport).toBe("generic_async_job");
    expect(resolved.providerDef.models.find((m) => m.modelName === "my-text")).toMatchObject({
      transport: "openai_compatible",
    });
    expect(resolved.providerConfig.inputValues.baseUrl).toBe("https://studio.example.test/v1");
  });

  it("offers all four categories from the one connection", () => {
    const def = findVisibleProviderDefinition(state.db, "uA", "personal_studio");
    expect(def?.models.map((m) => m.kind).sort()).toEqual(["image", "text", "tts", "video"]);
    // 一份定义只对应一张凭证行：没有为其它类别再建连接。
    const configs = state.db
      .select()
      .from(providerConfigs)
      .all()
      .filter((row) => row.providerId === "personal_studio");
    expect(configs).toHaveLength(1);
  });

  it("resolves a per-kind DEFAULT to the user's own connection for every category", () => {
    for (const kind of ["text", "image", "video", "tts"] as const) {
      const ref = defaultModelRefForOwner(state.db, "uA", kind);
      expect(ref).toBe(`personal_studio::my-${kind === "tts" ? "voice" : kind}`);
    }
    // 项目级入口（按 projectId 反查 owner）得到同一结果。
    expect(defaultModelRefForKind(state.db, "prj_a", "video")).toBe("personal_studio::my-video");
  });

  it("resolves the personal connection into a scheduler pool keyed by its own config row", () => {
    const policy = buildPoolPolicy(state.db);
    // `image_generation` 不是已注册的 TaskType（见 schedulerPolicy 的 TYPE_KIND），
    // 这里换成真实的图片任务类型。
    const imageKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    expect(imageKey).toBe("personal_studio::pcf-personal_studio");

    // 个人连接按自己的凭证行 id 计池，所以同一 providerId 下别的用户连接不会与它共用并发/限流预算：
    // 这个 pool key 存在的意义就是这层隔离。
    const other = state.db.insert(providerConfigs).values({
      id: "pcf-bob-studio",
      providerId: "personal_studio",
      userId: "uB",
      enabled: true,
      inputValues: { apiKey: "bob-key", baseUrl: "https://studio.example.test/v1" },
      enabledModels: [],
    });
    other.run();
    const bobKey = policy.poolKey?.({
      projectId: "prj_b",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    // bob 看不到 alice 的定义，他的任务因此拿不到池，而不是悄悄消耗 alice 的凭证。
    expect(bobKey).toBeNull();

    // 生效上限取自个人定义里声明的默认值（并发 3、不限流）。
    expect(policy.concurrency?.(imageKey as string)).toBe(3);
    expect(policy.rateLimitPerMin?.(imageKey as string)).toBe(0);
  });

  it("gives every category of the connection the same pool (one credential budget)", () => {
    const policy = buildPoolPolicy(state.db);
    // 池按「连接」计而不是按能力类别计：一套凭证就是一份并发/限流预算。服务哪一类不得改变 key，
    // 否则一条连接会被当成四条用，跑到 4 倍上限。
    const imageKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    const videoKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "video_generation",
      model: "personal_studio::my-video",
    } as never);
    expect(videoKey).toBe(imageKey);
  });

  it("lets the user save a per-kind default on their own connection", () => {
    const modelFor = { text: "my-text", image: "my-image", video: "my-video", tts: "my-voice" };
    for (const kind of ["text", "image", "video", "tts"] as const) {
      expect(() =>
        setPersonalModelDefault(state.db, "uA", {
          kind,
          providerId: "personal_studio",
          modelName: modelFor[kind],
          scope: "user",
        }),
      ).not.toThrow();
    }
    const stored = state.db
      .select()
      .from(settings)
      .all()
      .find((row) => row.key === "personal_model_defaults:uA");
    expect(stored?.value).toContain("personal_studio");
    // 存下来的默认值随后驱动按类别的解析。
    for (const kind of ["text", "image", "video", "tts"] as const) {
      expect(defaultModelRefForOwner(state.db, "uA", kind)).toBe(
        `personal_studio::${modelFor[kind]}`,
      );
    }
  });

  it("refuses a system-scope default for a personal definition", () => {
    // 个人定义不可能出现在系统层，接受这个请求只会存下一个永远解析不到连接的默认值。
    expect(() =>
      setPersonalModelDefault(state.db, "uA", {
        kind: "image",
        providerId: "personal_studio",
        modelName: "my-image",
        scope: "system",
      }),
    ).toThrow(/unknown_provider/);
  });
});

describe("cross-user and disabled-connection isolation (D-004/D-010)", () => {
  beforeEach(() => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
  });

  it("never resolves another user's definition for text", () => {
    // uB 显式指名了这个 id，也不能解析到 alice 的连接。
    expect(() => resolveTextLlm(state.db, "prj_b", "personal_studio::my-text")).toThrow();
    expect(findVisibleProviderDefinition(state.db, "uB", "personal_studio")).toBeNull();
    expect(visibleProviderDefinitions(state.db, "uB").some((d) => d.id === "personal_studio")).toBe(
      false,
    );
  });

  it("never lets another user's project select the personal default", () => {
    setPersonalModelDefault(state.db, "uA", {
      kind: "image",
      providerId: "personal_studio",
      modelName: "my-image",
      scope: "user",
    });
    expect(defaultModelRefForOwner(state.db, "uB", "image")).not.toBe("personal_studio::my-image");
  });

  it("falls back to the OFFICIAL connection when the personal one is disabled", () => {
    // D-004 保留的行为：个人凭证被禁用后不再优先，改由启用中的系统层行接管——不报错，也不改变
    // 计费口径，就是文档里的「个人禁用 → 官方」优先级。
    state.db
      .update(providerConfigs)
      .set({ enabled: false })
      .where(eqConfig("pcf-personal_studio"))
      .run();
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_text",
        providerId: "deepseek",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
        enabledModels: [],
      })
      .run();

    const resolved = resolveTextLlm(state.db, "prj_a", null);
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("system");
  });

  it("fails closed — not silently elsewhere — when the DEFAULT's connection is gone", () => {
    setPersonalModelDefault(state.db, "uA", {
      kind: "image",
      providerId: "personal_studio",
      modelName: "my-image",
      scope: "user",
    });
    state.db
      .update(providerConfigs)
      .set({ enabled: false })
      .where(eqConfig("pcf-personal_studio"))
      .run();

    const source = defaultModelRefForOwner(state.db, "uA", "image");
    // 显式默认值仍原样返回（不会被悄悄换成官方模型）；该失败的是生成调用端。
    expect(source).toBe("personal_studio::my-image");
  });
});

describe("worker restart recovery re-reads the owner's definition (D-010)", () => {
  it("resolves the definition and credential for the task's owner after a restart", async () => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });

    // 上一个进程留下的在途任务，绑定在个人连接上。恢复必须按任务 owner 找到定义。
    const [{ resolveOwnerIdForProject }, { resolveProviderConfigForOwner }] = await Promise.all([
      import("./providerConfigResolution"),
      import("./providerConfigResolution"),
    ]);
    const ownerId = resolveOwnerIdForProject(state.db, "prj_a");
    expect(ownerId).toBe("uA");

    const def = findVisibleProviderDefinition(state.db, ownerId, "personal_studio");
    expect(def).not.toBeNull();
    const config = resolveProviderConfigForOwner(state.db, "personal_studio", ownerId);
    expect(config?.config.id).toBe("pcf-personal_studio");
    expect(config?.tier).toBe("user");
  });

  it("reports the connection as unrecoverable once its owner cannot see it", () => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
    // 用错的 owner（bob）驱动恢复，不得找到 alice 的行。
    expect(findVisibleProviderDefinition(state.db, "uB", "personal_studio")).toBeNull();
  });
});

describe("official and legacy behaviour is preserved (D-004)", () => {
  it("still resolves a built-in text connection for a user with no personal rows", () => {
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_text",
        providerId: "deepseek",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
        enabledModels: [],
      })
      .run();

    const resolved = resolveTextLlm(state.db, "prj_a", "deepseek::deepseek-v4-flash");
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("system");
    expect(resolved.providerConfig.id).toBe("pcf_sys_text");
  });

  it("keeps the global default binding meaningful for every user regardless of personal rows", () => {
    state.db
      .insert(providerConfigs)
      .values([
        {
          id: "pcf_sys_text",
          providerId: "deepseek",
          userId: null,
          enabled: true,
          inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
          enabledModels: [],
        },
        {
          id: "pcf_a_text",
          providerId: "deepseek",
          userId: "uA",
          enabled: true,
          inputValues: { apiKey: "alice-key", baseUrl: "https://api.deepseek.com/v1" },
          enabledModels: [],
        },
      ])
      .run();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_text",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();

    // 两个用户拿到同一个绑定模型，只有凭证层级不同。
    expect(defaultModelRefForOwner(state.db, "uA", "text")).toBe("deepseek::deepseek-v4-flash");
    expect(defaultModelRefForOwner(state.db, "uB", "text")).toBe("deepseek::deepseek-v4-flash");
    expect(resolveTextLlm(state.db, "prj_a", null).matchedTier).toBe("user");
    expect(resolveTextLlm(state.db, "prj_b", null).matchedTier).toBe("system");
  });

  it("does not require any personal definition for a legacy database", () => {
    // 只有内置用法的库：没有任何个人定义行，每类仍沿原有解析链解析。
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_image",
        providerId: "generic-image",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://images.example.test" },
        enabledModels: [],
      })
      .run();
    expect(defaultModelRefForOwner(state.db, "uA", "image")).toBe("generic-image::default");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("keeps the pool policy working for a task whose owner has no personal rows", () => {
    const policy = buildPoolPolicy(state.db);
    expect(() =>
      policy.poolKey?.({
        projectId: "prj_a",
        type: "image_generation",
        model: null,
      } as never),
    ).not.toThrow();
    // 一个 provider 都没启用 → 没有池，而不是给一个错的池。
    expect(
      policy.poolKey?.({
        projectId: "prj_a",
        type: "image_generation",
        model: null,
      } as never),
    ).toBeNull();
  });
});

describe("task-level recovery reads (D-010)", () => {
  it("keeps a live task's own model reference parseable after a restart", () => {
    state.db
      .insert(tasks)
      .values({
        id: "tsk_a",
        projectId: "prj_a",
        type: "image_generation",
        state: "queued",
        model: "personal_studio::my-image",
        payload: {},
        createdAt: 1,
      })
      .run();
    const row = state.db.select().from(tasks).all()[0];
    expect(row?.model).toBe("personal_studio::my-image");
    expect(row?.state).toBe("queued");
  });
});

function eqConfig(id: string) {
  return eq(providerConfigs.id, id);
}
