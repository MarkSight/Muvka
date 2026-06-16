import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { resolveDefaultModelRef } from "./defaultModels";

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
