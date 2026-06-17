import { join } from "node:path";
import { createDb, modelBindings, providerConfigs, runMigrations } from "@markartland/db";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { repairInvalidDefaultModelBindings, resolveDefaultModelRef } from "./defaultModels";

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
  it("uses the project default model before global bindings or provider fallbacks", () => {
    expect(
      resolveDefaultModelRef({
        kind: "image",
        projectModel: "custom-image-provider::project-image",
        bindings: [{ kind: "image", providerId: "image-provider", modelName: "image-bound" }],
        configs: enabledConfigs,
        defs,
      }),
    ).toBe("custom-image-provider::project-image");
  });

  it("encodes the global default binding when the project has no model", () => {
    expect(
      resolveDefaultModelRef({
        kind: "video",
        projectModel: null,
        bindings: [{ kind: "video", providerId: "video-provider", modelName: "video-bound" }],
        configs: enabledConfigs,
        defs,
      }),
    ).toBe("video-provider::video-bound");
  });

  it("falls back to the first enabled provider model for the requested kind", () => {
    expect(
      resolveDefaultModelRef({
        kind: "video",
        projectModel: null,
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
