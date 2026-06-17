import { describe, expect, it } from "vitest";
import {
  buildModelOptions,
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
});
