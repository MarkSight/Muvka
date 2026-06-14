import { describe, expect, it } from "vitest";
import { buildModelOptions, resolveSelectedProviderId } from "./modelPickerState";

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

  it("uses only the selected provider's model list", () => {
    const options = buildModelOptions({
      kind: "text",
      selectedProvider: providers[0]!,
      remoteModels: [
        { kind: "text", name: "deepseek-v4-flash", modelName: "deepseek-v4-flash" },
        { kind: "text", name: "deepseek-v4-pro", modelName: "deepseek-v4-pro" },
      ],
      comfyFiles: [],
      value: { providerId: "lmstudio", modelName: "qwen3-local" },
    });

    expect(options.map((option) => option.value)).toEqual([
      "deepseek-v4-flash",
      "deepseek-v4-pro",
    ]);
  });
});
