import { describe, expect, it } from "vitest";
import {
  buildModelOptions,
  catalogRowsToProviders,
  comfyFamilyPickerValue,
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
  it("同名视频工作流只显示一次，并保留已选的注册引用", () => {
    const files = [
      { id: "old", kind: "video", name: "MiniMax H3 Studio · 图生视频" },
      { id: "current", kind: "video", name: "MiniMax H3 Studio · 图生视频" },
      { id: "text", kind: "video", name: "MiniMax H3 Studio · 文生视频" },
    ];
    const options = buildModelOptions({
      kind: "video",
      selectedProvider: { id: "comfyui", name: "ComfyUI", models: [] },
      remoteModels: undefined,
      comfyFiles: files,
      value: { providerId: "comfyui", modelName: "comfyui-video:current" },
    });
    expect(options).toEqual([
      { label: files[0]!.name, value: "comfyui-video:current" },
      { label: files[2]!.name, value: "comfyui-video:text" },
    ]);
  });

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
        providerName: "Local Qwen gateway (OpenAI-compatible)",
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

// 2026-10-09 族选档（docs/designs/2026-10-09-资产清单图片模型选择.md D-004/D-006）：
// comfyui 图片工作流按「模型族」折叠，已退役族隐藏；旧的具体档位 ref 归一到族选中态。
const STUDIO_FILE_IDS = ["cwf_t2i", "cwf_ref1", "cwf_ref2", "cwf_compose1", "cwf_compose2"];
const familyComfyFiles = [
  ...STUDIO_FILE_IDS.map((id) => ({
    id,
    name: `Qwen-Image Studio workflow ${id}`,
    kind: "image",
    generationFamily: "qwen-image-studio",
  })),
  {
    id: "cwf_configa",
    name: "MiniMax H3 Config A · 文生图",
    kind: "image",
    generationFamily: "legacy-configa-image",
  },
  { id: "cwf_custom", name: "自定义工作流", kind: "image" },
];
const comfyProvider = { id: "comfyui", name: "ComfyUI", models: [] };

describe("buildModelOptions comfyImageFamily", () => {
  it("studio 族工作流折叠为一个族选项，退役族隐藏，未标注族的个人工作流照列", () => {
    const options = buildModelOptions({
      kind: "image",
      selectedProvider: comfyProvider,
      remoteModels: undefined,
      comfyFiles: familyComfyFiles,
      value: null,
      comfyImageFamily: true,
    });
    expect(options).toEqual([
      { label: "comfyui-studio-image", value: "comfyui-studio-image" },
      { label: "自定义工作流", value: "comfyui-image:cwf_custom" },
    ]);
  });

  it("关闭 prop 时保持逐工作流列表（画布 / 设置页现状）", () => {
    const options = buildModelOptions({
      kind: "image",
      selectedProvider: comfyProvider,
      remoteModels: undefined,
      comfyFiles: familyComfyFiles,
      value: null,
    });
    expect(options).toHaveLength(familyComfyFiles.length);
  });

  it("没有 ready 的 studio 行时不虚设族选项", () => {
    const options = buildModelOptions({
      kind: "image",
      selectedProvider: comfyProvider,
      remoteModels: undefined,
      comfyFiles: [familyComfyFiles[5]!, familyComfyFiles[6]!],
      value: null,
      comfyImageFamily: true,
    });
    expect(options).toEqual([{ label: "自定义工作流", value: "comfyui-image:cwf_custom" }]);
  });
});

describe("comfyFamilyPickerValue", () => {
  it("旧工具条的具体工作流 ref 按族标注归一为族 ref", () => {
    expect(
      comfyFamilyPickerValue(
        { providerId: "comfyui", modelName: "comfyui-image:cwf_ref1" },
        familyComfyFiles,
      ),
    ).toEqual({ providerId: "comfyui", modelName: "comfyui-studio-image" });
  });

  it("注册表钉住形态的 studio 档位 ref 同样归一", () => {
    expect(
      comfyFamilyPickerValue(
        { providerId: "comfyui", modelName: "comfyui-studio-image-compose2:cwf_compose2" },
        familyComfyFiles,
      ),
    ).toEqual({ providerId: "comfyui", modelName: "comfyui-studio-image" });
  });

  it("已退役 Config A 的旧 ref 不映射（stale 值诚实可见）", () => {
    const value = { providerId: "comfyui", modelName: "comfyui-image:cwf_configa" };
    expect(comfyFamilyPickerValue(value, familyComfyFiles)).toEqual(value);
  });

  it("其他 provider 的值与族 ref 本身原样返回", () => {
    const cloud = { providerId: "doubao-seedream", modelName: "doubao-seedream-5-0" };
    expect(comfyFamilyPickerValue(cloud, familyComfyFiles)).toEqual(cloud);
    const family = { providerId: "comfyui", modelName: "comfyui-studio-image" };
    expect(comfyFamilyPickerValue(family, familyComfyFiles)).toEqual(family);
    expect(comfyFamilyPickerValue(null, familyComfyFiles)).toBeNull();
  });
});
