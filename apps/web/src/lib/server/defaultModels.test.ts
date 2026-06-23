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
  it("ignores the project-level defaultTextModel and uses the global binding", () => {
    // Regression: a per-project model used to silently shadow the global
    // default, so switching Model Services had no effect and conversations
    // flipped provider mid-stream. The project tier is gone.
    const db = makeDb();
    db.insert(users).values({ id: "usr_1", name: "t", passwordHash: "x", createdAt: 0 }).run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "P",
        // A project default pointing at LM Studio — must be ignored.
        defaultTextModel: "lmstudio::qwen3-local",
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
