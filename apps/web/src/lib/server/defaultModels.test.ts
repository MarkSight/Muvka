import { join } from "node:path";
import {
  createDb,
  modelBindings,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  defaultModelRefForKind,
  repairInvalidDefaultModelBindings,
  resolveDefaultModelRef,
} from "./defaultModels";

const defs: ProviderDef[] = [
  {
    id: "image-provider",
    version: "1.0",
    name: "Image Provider",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "image",
        name: "Default Image",
        modelName: "image-default",
        modes: ["text"],
        aspectRatios: ["1:1"],
        supportsNegativePrompt: false,
        promptLanguage: "auto",
        referenceStrengthSupported: false,
      },
    ],
  },
  {
    id: "video-provider",
    version: "1.0",
    name: "Video Provider",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
{
	        kind: "video",
	        name: "Default Video",
	        modelName: "video-default",
	        promptFormat: "first_frame",
	        maxReferenceImages: 1,
	        supportsAudio: false,
	        durations: [5],
	        resolutions: ["720p"],
	        aspectRatios: ["16:9"],
	        supportsNegativePrompt: false,
	        promptLanguage: "auto",
	        referenceStrengthSupported: false,
	      },
    ],
  },
];

const enabledConfigs: ProviderConfig[] = defs.map((def) => ({
  id: `cfg_${def.id}`,
  providerId: def.id,
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: {},
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
}));

describe("resolveDefaultModelRef", () => {
  // Single global source of truth: there is no project-level model tier. The
  // global default binding wins, then a first-enabled-provider fallback.
  it("encodes the global default binding for the requested kind", () => {
    expect(
      resolveDefaultModelRef({
        kind: "video",
        bindings: [{ kind: "video", providerId: "video-provider", modelName: "video-bound" }],
        configs: enabledConfigs,
        defs,
      }),
    ).toBe("video-provider::video-bound");
  });

  it("falls back to the first enabled provider model when there is no binding", () => {
    expect(
      resolveDefaultModelRef({
        kind: "video",
        bindings: [],
        configs: enabledConfigs,
        defs,
      }),
    ).toBe("video-provider::video-default");
  });
});

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("repairInvalidDefaultModelBindings", () => {
  it("replaces a disabled text provider binding with the first enabled text provider", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "pcf_lmstudio",
          providerId: "lmstudio",
          enabled: false,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "lmstudio",
        modelName: "qwen3-local",
      })
      .run();

    repairInvalidDefaultModelBindings(db);

    expect(db.select().from(modelBindings).get()).toMatchObject({
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
    });
  });
});

describe("defaultModelRefForKind — single global source of truth", () => {
  it("resolves the text model from the global binding only, ignoring any project", () => {
    // Regression: a per-project model used to silently shadow the global
    // default, so switching Model Services had no effect and conversations
    // flipped provider mid-stream. The project tier — including its schema
    // columns (default_*_model) — is gone entirely.
    const db = makeDb();
    db.insert(users).values({ id: "usr_1", name: "t", passwordHash: "x", createdAt: 0 }).run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "P",
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "pcf_lmstudio",
          providerId: "lmstudio",
          enabled: true,
          inputValues: {},
          enabledModels: ["qwen3-local"],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    // Global default text binding points at DeepSeek.
    db.insert(modelBindings)
      .values({
        id: "bnd_text",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();

    expect(defaultModelRefForKind(db, "prj_1", "text")).toBe("deepseek::deepseek-v4-flash");
  });
});

describe("regression: 图片/视频生成必须始终解析出可发送的模型（2026-06-22）", () => {
  // 用户报告：图片/视频生成本来秒发给 API，某次改动后发不出去/发送失败。该路径
  // 一直没有测试拦截。生成 route 在 defaultModelRefForKind 返回 null 时会 409
  // model_not_configured，于是"发送失败"。因此只要 enabled 的 image/video provider
  // 存在，解析就必须返回非空模型，否则发送被永久卡死。
  //
  // 复刻真实线上配置：只有一条 text 全局 binding（deepseek），没有任何 image/video
  // binding，项目也没有项目级图/视模型，但 ComfyUI 已启用。此前/此后解析都必须经
  // "第一个可用 provider" 回退到 comfyui。任何模型解析改动若打破这点，本测试变红。
  function seedLiveConfig() {
    const db = makeDb();
    db.insert(users).values({ id: "u", name: "u", passwordHash: "x", createdAt: 0 }).run();
    db.insert(projects)
      .values({ id: "p", userId: "u", name: "P", createdAt: 0, updatedAt: 0 })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "c_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: { apiKey: "x" },
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "c_comfyui",
          providerId: "comfyui",
          enabled: true,
          inputValues: { baseUrl: "http://comfy:8188" },
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    // 唯一的全局 binding 是 text；没有 image/video binding。
    db.insert(modelBindings)
      .values({
        id: "b_text",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();
    return db;
  }

  it("image 解析为启用的 ComfyUI 图片模型（非 null，route 不会 409）", () => {
    expect(defaultModelRefForKind(seedLiveConfig(), "p", "image")).toBe("comfyui::comfyui-image");
  });

  it("video 解析为启用的 ComfyUI 视频模型（非 null，route 不会 409）", () => {
    expect(defaultModelRefForKind(seedLiveConfig(), "p", "video")).toBe("comfyui::comfyui-video");
  });
});
