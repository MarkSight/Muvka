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
import { defaultTextModelName, encodeModelRef, resolveTextModelCandidate } from "./llm";

const defs: ProviderDef[] = [
  {
    id: "deepseek",
    version: "1.0",
    name: "DeepSeek",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "https://api.deepseek.com/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "DeepSeek V4 Flash",
        modelName: "deepseek-v4-flash",
        supportsThinking: false,
        contextWindow: 128000,
        maxOutputTokens: 8192,
        supportsPromptCache: true,
      },
    ],
  },
  {
    id: "lmstudio",
    version: "1.0",
    name: "LM Studio",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "http://127.0.0.1:1234/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Loaded local model",
        modelName: "local-model",
        supportsThinking: false,
        contextWindow: 131072,
        maxOutputTokens: 32768,
        supportsPromptCache: false,
      },
    ],
  },
];

const configs: ProviderConfig[] = defs.map((def) => ({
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

describe("resolveTextModelCandidate", () => {
  it("honors encoded provider references for dynamic model names", () => {
    const resolved = resolveTextModelCandidate(
      [configs[0]!, configs[1]!],
      defs,
      encodeModelRef("lmstudio", "qwen3-local"),
    );

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("uses a dynamic model name when a single enabled text provider is available", () => {
    const resolved = resolveTextModelCandidate([configs[1]!], defs, "qwen3-local");

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("does not guess a provider for an unknown dynamic model with multiple enabled providers", () => {
    expect(resolveTextModelCandidate(configs, defs, "qwen3-local")).toBeNull();
  });
});

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("defaultTextModelName", () => {
  it("falls back when the saved global text binding points at a disabled provider", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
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

    expect(defaultTextModelName(db, "prj_1")).toBe("deepseek::deepseek-v4-flash");
  });
});
