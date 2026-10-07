import { describe, expect, it } from "vitest";
import {
  buildModelOptions,
  catalogRowsToProviders,
  modelSelectionForProviderChange,
  pickerValueToStoredTextModel,
  resolveSelectedProviderId,
  storedTextModelToPickerValue,
} from "./modelPickerState";

const providers = [
  {
    id: "deepseek",
    name: "DeepSeek",
    models: [
      { kind: "text", name: "DeepSeek V4 Flash", modelName: "deepseek-v4-flash" },
      { kind: "text", name: "DeepSeek V4 Pro", modelName: "deepseek-v4-pro" },
    ],
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    models: [{ kind: "text", name: "Loaded local model", modelName: "local-model" }],
  },
];

describe("ModelPicker state helpers", () => {
  it("keeps the provider from the saved value instead of matching a model name on another provider", () => {
    expect(
      resolveSelectedProviderId({
        providers,
        kind: "text",
        value: { providerId: "deepseek", modelName: "qwen3-local" },
        draftProviderId: null,
      }),
    ).toBe("deepseek");
  });

  it("preserves a saved provider id that is not currently selectable", () => {
    expect(
      resolveSelectedProviderId({
        providers: [providers[0]!],
        kind: "text",
        value: { providerId: "lmstudio", modelName: "qwen3-local" },
        draftProviderId: null,
      }),
    ).toBe("lmstudio");
  });

  it("uses only the selected provider's model list", () => {
    const selectedProvider = providers.find((provider) => provider.id === "deepseek");
    if (!selectedProvider) throw new Error("Missing DeepSeek test provider");

    const options = buildModelOptions({
      kind: "text",
      selectedProvider,
      remoteModels: [
        { kind: "text", name: "deepseek-v4-flash", modelName: "deepseek-v4-flash" },
        { kind: "text", name: "deepseek-v4-pro", modelName: "deepseek-v4-pro" },
      ],
      comfyFiles: [],
      value: { providerId: "lmstudio", modelName: "qwen3-local" },
    });

    expect(options.map((option) => option.value)).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"]);
  });

  it("selects the provider's first model when changing provider", () => {
    expect(
      modelSelectionForProviderChange({
        providerId: "deepseek",
        providers,
        kind: "text",
      }),
    ).toEqual({ providerId: "deepseek", modelName: "deepseek-v4-flash" });
  });

  it("stores text model selections with their provider", () => {
    expect(
      pickerValueToStoredTextModel({
        providerId: "lmstudio",
        modelName: "qwen3.6-35b-a3b-claude-4.7-opus-reasoning-distilled-apex",
      }),
    ).toBe("lmstudio::qwen3.6-35b-a3b-claude-4.7-opus-reasoning-distilled-apex");
  });

  it("loads encoded and legacy text model values into the picker", () => {
    expect(
      storedTextModelToPickerValue(
        "lmstudio::qwen3.6-35b-a3b-claude-4.7-opus-reasoning-distilled-apex",
      ),
    ).toEqual({
      providerId: "lmstudio",
      modelName: "qwen3.6-35b-a3b-claude-4.7-opus-reasoning-distilled-apex",
    });
    expect(storedTextModelToPickerValue("deepseek-v4-flash")).toEqual({
      providerId: "",
      modelName: "deepseek-v4-flash",
    });
  });

  it("groups catalog rows into level-1 providers keeping the catalog order", () => {
    const providers = catalogRowsToProviders([
      {
        providerId: "qwen-studio",
        providerName: "Config A · RTX 6000D Studio",
        kind: "text",
        name: "Qwen3.8-27B-FP8",
        modelName: "Qwen3.8-27B-FP8",
      },
      {
        providerId: "openrouter",
        providerName: "OpenRouter",
        kind: "text",
        name: "openrouter/auto",
        modelName: "openrouter/auto",
      },
      {
        providerId: "openrouter",
        providerName: "OpenRouter",
        kind: "text",
        name: "deepseek/deepseek-v4",
        modelName: "deepseek/deepseek-v4",
      },
    ]);

    expect(providers.map((provider) => provider.id)).toEqual(["qwen-studio", "openrouter"]);
    expect(providers[1]?.models).toEqual([
      { kind: "text", name: "openrouter/auto", modelName: "openrouter/auto" },
      { kind: "text", name: "deepseek/deepseek-v4", modelName: "deepseek/deepseek-v4" },
    ]);
  });

  it("returns an empty level-1 list for empty catalog rows", () => {
    expect(catalogRowsToProviders([])).toEqual([]);
  });
});
