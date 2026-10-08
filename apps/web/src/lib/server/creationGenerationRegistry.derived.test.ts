import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { resolveGenerationProfile } from "@markartland/providers";
import {
  type GenerationRecipe,
  type PersonalProviderDefinitionInput,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CREATION_GENERATION_PROFILE_REGISTRY,
  buildCreationModelCatalog,
  deriveOpenAiImageCreationProfiles,
  resolveCreationAvailability,
} from "./creationGenerationRegistry";

/**
 * 20261007 已连接自定义模型进入创作目录（docs/designs/2026-10-07-已连接自定义模型进入创作目录.md）：
 * 用户自建的 `openai_image` 连接（如「火山agent」）在设置里已启用并测试通过，创作首页的
 * 模型下拉此前却看不到——目录只从静态注册表组装。这里锁定派生规则与四个入口的同一口径：
 * 派生条件（启用 + 白名单 + openai_image 传输 + 静态去重）、目录条目形状、可用性判定，
 * 以及提交解析器对钉选自定义模型的放行。
 */

const state: { db: MarkArtLandDb } = { db: undefined as never };

const DRIZZLE_DIR = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

const openAiImageInput: PersonalProviderDefinitionInput =
  PersonalProviderDefinitionInputSchema.parse({
    name: "火山agent",
    capabilities: ["image"],
    transport: "openai_image",
    models: [{ kind: "image", modelName: "doubao-seedream-4-0-250828" }],
  });

const genericAsyncInput: PersonalProviderDefinitionInput =
  PersonalProviderDefinitionInputSchema.parse({
    name: "My generic studio",
    capabilities: ["image"],
    transport: "generic_async_job",
    models: [{ kind: "image", modelName: "my-generic-image" }],
  });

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

function connect(
  id: string,
  baseUrl: string,
  options: { enabled?: boolean; enabledModels?: string[]; userId?: string } = {},
) {
  state.db
    .insert(providerConfigs)
    .values({
      id: `pcf-${id}`,
      providerId: id,
      userId: options.userId ?? "uA",
      enabled: options.enabled ?? true,
      inputValues: { apiKey: "k", baseUrl },
      enabledModels: options.enabledModels ?? [],
    })
    .run();
}

function imageRecipe(
  selection: { policy: "auto" } | { policy: "pinned"; providerId: string; modelName: string },
): GenerationRecipe {
  return {
    modality: "image",
    mode: "text",
    prompt: { text: "雨夜街角的少女" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection,
    output: { image: { count: 1, aspect: "9:16", resolution: "2K", format: "png" } },
  };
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
});

describe("deriveOpenAiImageCreationProfiles", () => {
  it("derives a text-mode profile from an enabled personal openai_image connection", () => {
    definePersonal(openAiImageInput, "personal_huoshan", "uA");
    connect("personal_huoshan", "https://ark.example.test/api/v3");

    const derived = deriveOpenAiImageCreationProfiles(state.db, "uA");
    expect(derived.map((profile) => `${profile.providerId}/${profile.modelName}`)).toEqual([
      "personal_huoshan/doubao-seedream-4-0-250828",
    ]);
    const profile = derived[0];
    if (!profile) throw new Error("expected one derived profile");
    expect(profile.modality).toBe("image");
    expect(profile.profileVersion).toBe("2026-10-openai-image-derived-v1");
    // 个人定义的图片模型没有能力声明字段（schema 默认 modes ["text"]）——只派生文生图，
    // 不把未核实的参考图能力标注成已支持。
    expect(profile.modes.map((mode) => mode.mode)).toEqual(["text"]);
    const textMode = profile.modes[0];
    if (!textMode) throw new Error("expected a text mode capability");
    expect(textMode.inputs).toEqual([]);
    // 画幅来自定义声明（schema 默认三档），fixed 种类；分辨率梯是 openai_image 传输
    // 换算契约里的 K 档（1K/2K；4K 未核实不声明）。
    expect(textMode.aspect).toEqual({ kind: "fixed", values: ["1:1", "9:16", "16:9"] });
    expect(textMode.resolutionDurations.map((entry) => entry.resolution)).toEqual(["1K", "2K"]);
    expect(textMode.audioOutput).toBe("none");
  });

  it("does not derive while the connection is disabled", () => {
    definePersonal(openAiImageInput, "personal_huoshan", "uA");
    connect("personal_huoshan", "https://ark.example.test/api/v3", { enabled: false });

    expect(deriveOpenAiImageCreationProfiles(state.db, "uA")).toEqual([]);
  });

  it("respects the per-model whitelist (registry agreement with enabledModels)", () => {
    const twoModels = PersonalProviderDefinitionInputSchema.parse({
      name: "火山agent",
      capabilities: ["image"],
      transport: "openai_image",
      models: [
        { kind: "image", modelName: "model-a" },
        { kind: "image", modelName: "model-b" },
      ],
    });
    definePersonal(twoModels, "personal_huoshan", "uA");
    // model-a 被逐模型开关停用：白名单只剩 model-b。
    connect("personal_huoshan", "https://ark.example.test/api/v3", {
      enabledModels: ["model-b"],
    });

    expect(
      deriveOpenAiImageCreationProfiles(state.db, "uA").map((profile) => profile.modelName),
    ).toEqual(["model-b"]);
  });

  it("does not derive for transports the creation worker cannot dispatch", () => {
    definePersonal(genericAsyncInput, "personal_generic", "uA");
    connect("personal_generic", "https://studio.example.test/v1");

    expect(deriveOpenAiImageCreationProfiles(state.db, "uA")).toEqual([]);
  });

  it("never duplicates a model already covered by the static registry (static wins)", () => {
    // 内置 doubao-seedream 定义（openai_image 传输）已在静态注册表里，开启它的连接
    // 不得再派生出同一 (providerId, modelName) 的通用档。
    connect("doubao-seedream", "https://ark.example.test/api/v3");

    const derived = deriveOpenAiImageCreationProfiles(state.db, "uA");
    const staticPairs = new Set(
      CREATION_GENERATION_PROFILE_REGISTRY.map((p) => `${p.providerId}/${p.modelName}`),
    );
    for (const profile of derived) {
      expect(staticPairs.has(`${profile.providerId}/${profile.modelName}`)).toBe(false);
    }
    expect(derived.some((profile) => profile.providerId === "doubao-seedream")).toBe(false);
  });

  it("keeps one user's definitions out of another user's registry", () => {
    definePersonal(openAiImageInput, "personal_huoshan", "uA");
    connect("personal_huoshan", "https://ark.example.test/api/v3");

    expect(deriveOpenAiImageCreationProfiles(state.db, "uB")).toEqual([]);
  });
});

describe("creation catalog with derived profiles", () => {
  it("lists the connected custom model as a connected cloud family and marks its provider available", () => {
    definePersonal(openAiImageInput, "personal_huoshan", "uA");
    connect("personal_huoshan", "https://ark.example.test/api/v3");

    const availability = resolveCreationAvailability(state.db, "uA");
    expect(availability).toContainEqual({
      providerId: "personal_huoshan",
      state: "connected",
    });

    const entry = buildCreationModelCatalog(state.db, "uA").find(
      (candidate) => candidate.capability.providerId === "personal_huoshan",
    );
    expect(entry).toBeDefined();
    expect(entry?.availability).toBe("connected");
    expect(entry?.deployment).toBe("cloud");
    expect(entry?.familyId).toBe("personal_huoshan:doubao-seedream-4-0-250828");
    expect(entry?.familyLabel).toBe("火山agent · doubao-seedream-4-0-250828");
  });

  it("lets the submit resolver accept a recipe pinned to the custom model (auto included)", () => {
    definePersonal(openAiImageInput, "personal_huoshan", "uA");
    connect("personal_huoshan", "https://ark.example.test/api/v3");

    const profiles = [
      ...CREATION_GENERATION_PROFILE_REGISTRY,
      ...deriveOpenAiImageCreationProfiles(state.db, "uA"),
    ];
    const availability = resolveCreationAvailability(state.db, "uA");

    const pinned = resolveGenerationProfile({
      recipe: imageRecipe({
        policy: "pinned",
        providerId: "personal_huoshan",
        modelName: "doubao-seedream-4-0-250828",
      }),
      profiles,
      availability,
    });
    expect(pinned.ok).toBe(true);
    if (pinned.ok) {
      expect(pinned.chosen.profile.providerId).toBe("personal_huoshan");
    }

    // 只启用自定义连接的用户，auto 图片提交从「无候选失败」变为选中该模型。
    const auto = resolveGenerationProfile({
      recipe: imageRecipe({ policy: "auto" }),
      profiles,
      availability,
    });
    expect(auto.ok).toBe(true);
    if (auto.ok) {
      expect(auto.chosen.profile.providerId).toBe("personal_huoshan");
    }
  });
});
