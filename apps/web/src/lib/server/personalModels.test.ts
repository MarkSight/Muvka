import { join } from "node:path";
import {
  createDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import {
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { defaultModelRefForKind } from "./defaultModels";
import { resolveTextLlm } from "./llm";
import {
  OwnerModelSourceError,
  clearPersonalModelDefault,
  ownerDefaultModelSource,
  setPersonalModelDefault,
} from "./personalModels";
import { resolveJobProvider } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values([
      { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  // usr_a 的个人 DeepSeek 连接；usr_b 没有。
  db.insert(providerConfigs)
    .values({
      id: "pcf_a_deepseek",
      providerId: "deepseek",
      userId: "usr_a",
      enabled: true,
      inputValues: { apiKey: "a-key", baseUrl: "https://a.example.test/v1" },
      enabledModels: ["deepseek-v4-flash"],
    })
    .run();
  // 系统层官方连接（所有人共享的回退）。
  db.insert(providerConfigs)
    .values([
      {
        id: "pcf_sys_text",
        providerId: "openai-compatible",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://official.example.test/v1" },
        enabledModels: ["custom"],
      },
      {
        id: "pcf_sys_image",
        providerId: "generic-image",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://images.example.test" },
        enabledModels: [],
      },
    ])
    .run();
  // 全局默认文本绑定指向官方 provider。
  db.insert(modelBindings)
    .values({
      id: "bnd_text",
      projectId: null,
      kind: "text",
      slot: "default",
      providerId: "openai-compatible",
      modelName: "custom",
    })
    .run();
  // 每个用户一个项目。
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_a", "usr_a", "A project", 1, 1);
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_b", "usr_b", "B project", 1, 1);
  return db;
}

describe("personal default model resolution (D-004)", () => {
  it("ranks the owner's personal default above the global binding", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });

    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
  });

  it("honors an explicit official-scope default even when a personal connection exists", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "openai-compatible",
      modelName: "custom",
      scope: "system",
    });

    const source = ownerDefaultModelSource(db, "usr_a", "text");
    expect(source?.tier).toBe("system");
    expect(source?.unavailable).toBe(false);
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("openai-compatible::custom");
  });

  it("blocks with connection_unavailable instead of silently draining the official source", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });
    db.update(providerConfigs).set({ enabled: false }).where(eqProvider("pcf_a_deepseek")).run();

    const source = ownerDefaultModelSource(db, "usr_a", "text");
    expect(source?.unavailable).toBe(true);
    // 引用仍然存在（状态灯能渲染它）…
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
    // …但真实调用必须报稳定错误，绝不回退。
    expect(() => resolveTextLlm(db, "prj_a", "deepseek::deepseek-v4-flash")).toThrow(
      /connection_unavailable/,
    );

    // 媒体 worker 同理。
    setPersonalModelDefault(db, "usr_a", {
      kind: "image",
      providerId: "generic-image",
      modelName: "default",
      scope: "system",
    });
    db.update(providerConfigs).set({ enabled: false }).where(eqProvider("pcf_sys_image")).run();
    expect(() => resolveJobProvider(db, "prj_a", "image", null)).toThrow(/connection_unavailable/);
  });

  it("regression: 请求冻结的 pin 优先于 owner 默认模型（2026-10-03）", () => {
    const db = makeDb();
    // 个人图片连接提供两个模型，默认指向其中一个；composer/生产任务冻结的是另一个。
    // 旧的解析顺序（默认先于 pin）会把每个 pin ≠ 默认的请求在 dispatch 点判成
    // model_binding_missing，用户换任何非默认模型生成都必然失败。
    const definition = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "Pinned image service",
        capabilities: ["image"],
        transport: "generic_async_job",
        models: [
          { kind: "image", modelName: "custom-img-a", name: "A" },
          { kind: "image", modelName: "custom-img-b", name: "B" },
        ],
      }),
      "personal_test_img_pin1",
    );
    db.insert(personalProviderDefinitions)
      .values({
        id: definition.id,
        userId: "usr_a",
        definition,
        capabilities: ["image"],
        revision: 1,
        requestId: "req-img-pin",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_img",
        providerId: definition.id,
        userId: "usr_a",
        enabled: true,
        inputValues: { apiKey: "k", baseUrl: "https://img.example.test" },
        enabledModels: [],
      })
      .run();
    setPersonalModelDefault(db, "usr_a", {
      kind: "image",
      providerId: definition.id,
      modelName: "custom-img-a",
      scope: "user",
    });

    // pin 赢过默认：冻结的请求按冻结的模型派发。
    const pinned = resolveJobProvider(db, "prj_a", "image", `${definition.id}::custom-img-b`);
    expect(pinned?.modelName).toBe("custom-img-b");
    expect(pinned?.def.id).toBe(definition.id);

    // 没有 pin 时才落回 owner 默认。
    const byDefault = resolveJobProvider(db, "prj_a", "image", null);
    expect(byDefault?.modelName).toBe("custom-img-a");
  });

  it("keeps defaults scoped per user", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });

    // usr_b 没有个人 deepseek 连接也没有默认绑定 → 走全局链。
    expect(defaultModelRefForKind(db, "prj_b", "text")).toBe("openai-compatible::custom");
  });

  it("rejects illegal models and sources when saving", () => {
    const db = makeDb();
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "no-such-provider",
        modelName: "m",
        scope: "user",
      }),
    ).toThrow(OwnerModelSourceError);
    expect(() =>
      setPersonalModelDefault(db, "usr_b", {
        kind: "text",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
        scope: "user",
      }),
    ).toThrow(/connection_not_enabled/);
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "deepseek",
        modelName: "not-a-real-model",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "holocron" as never,
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
        scope: "user",
      }),
    ).toThrow(OwnerModelSourceError);
  });

  it("lets a real worker resolve the same config id the user picked", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "image",
      providerId: "generic-image",
      modelName: "default",
      scope: "system",
    });

    const provider = resolveJobProvider(db, "prj_a", "image", null);
    expect(provider?.config.id).toBe("pcf_sys_image");
    expect(provider?.modelName).toBe("default");

    clearPersonalModelDefault(db, "usr_a", "image");
    const fallback = resolveJobProvider(db, "prj_a", "image", null);
    expect(fallback?.config.id).toBe("pcf_sys_image"); // 图片 provider 本来也只有这一个启用
  });

  it("accepts a manually registered model under the kind its definition declares", () => {
    const db = makeDb();
    const definition = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "Alice text service",
        capabilities: ["text"],
        transport: "openai_compatible",
        models: [{ kind: "text", modelName: "manual-model", name: "Manual" }],
      }),
      "personal_a",
    );
    db.insert(personalProviderDefinitions)
      .values({
        id: "personal_a",
        userId: "usr_a",
        definition,
        capabilities: ["text"],
        revision: 1,
        requestId: "req-a",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_personal",
        providerId: "personal_a",
        userId: "usr_a",
        enabled: true,
        inputValues: { apiKey: "a-key", baseUrl: "https://a.example.test/v1" },
        // `enabledModels` 保留旧的裸模型名语义：没有 kind 列。
        enabledModels: ["manual-model"],
      })
      .run();

    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).not.toThrow();
    expect(ownerDefaultModelSource(db, "usr_a", "text")?.ref).toBe("personal_a::manual-model");

    // 裸模型名只在定义声明的那个 kind 下合法。
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "tts",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);

    // 别的用户完全解析不到这个定义。
    expect(() =>
      setPersonalModelDefault(db, "usr_b", {
        kind: "text",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).toThrow(/unknown_provider/);
  });

  // 内置 openai 兼容连接（LM Studio 等）的「模型」面板列出的是远端发现的名字（remote 条目
  // 不进定义的静态 models），设为默认必须放行，否则设置页必然 400 model_not_available。
  it("accepts a remote-discovered model that the static definition does not declare", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_lmstudio",
        providerId: "lmstudio",
        userId: "usr_a",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1234/v1" },
        // 空 = 全部启用：发现的模型不在白名单里也照常放行。
        enabledModels: [],
      })
      .run();

    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "lmstudio",
        modelName: "Qwen3-8-27B-FP8",
        scope: "user",
      }),
    ).not.toThrow();
    expect(ownerDefaultModelSource(db, "usr_a", "text")?.ref).toBe("lmstudio::Qwen3-8-27B-FP8");
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("lmstudio::Qwen3-8-27B-FP8");
  });

  it("rejects an undeclared model that the per-model whitelist has disabled", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_lmstudio_wl",
        providerId: "lmstudio",
        userId: "usr_a",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1234/v1" },
        enabledModels: ["local-model"],
      })
      .run();

    // 白名单非空且不含这个名字——目录会把它藏起来，默认也不该绕过逐模型开关。
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "lmstudio",
        modelName: "Qwen3-8-27B-FP8",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);
    // 已声明的名字不受白名单影响（既有口径）。
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "lmstudio",
        modelName: "local-model",
        scope: "user",
      }),
    ).not.toThrow();
  });

  it("rejects an undeclared model on a connection whose transport has no discovery", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_comfyui",
        providerId: "comfyui",
        userId: "usr_a",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:8191" },
        enabledModels: [],
      })
      .run();

    // ComfyUI 这类非 openai 兼容传输的面板清单只含静态声明；未声明的名字不能成为默认。
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "image",
        providerId: "comfyui",
        modelName: "some-workflow-not-declared",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);
  });
});

function eqProvider(id: string) {
  return eq(providerConfigs.id, id);
}
