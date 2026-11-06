import { ProviderDefSchema } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin";

// D-704：内置目录本期没有任何模型有蒙版编辑的契约测试或部署证据，全部按未核实处理。
describe("D-704 内置目录不声明 maskEdit", () => {
  it("没有任何内置图片模型声明 maskEdit: true（同步图片传输尚未实现蒙版编辑请求形态）", () => {
    const declared: string[] = [];
    for (const provider of BUILTIN_PROVIDERS) {
      for (const model of provider.models) {
        if (model.kind === "image" && model.maskEdit === true) {
          declared.push(`${provider.id}/${model.name}`);
        }
      }
    }
    expect(declared).toEqual([]);
  });

  it("maskEdit: true 只允许出现在 generic_async_job / comfyui 两种传输上", () => {
    const allowed = new Set(["generic_async_job", "comfyui"]);
    const offenders: string[] = [];
    for (const provider of BUILTIN_PROVIDERS) {
      for (const model of provider.models) {
        if (model.kind === "image" && model.maskEdit === true && !allowed.has(provider.transport)) {
          offenders.push(`${provider.id}/${model.name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

// D-808：识别连接没有官方端点，内置只提供「自部署」模板；响应形状未核实一律 text。
describe("D-808 内置识别定义", () => {
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "generic-transcription");

  it("通过 schema，传输与默认并发符合自部署单卡串行", () => {
    expect(def).toBeDefined();
    expect(() => ProviderDefSchema.parse(def)).not.toThrow();
    expect(def?.transport).toBe("generic_transcription");
    expect(def?.defaultConcurrency).toBe(1);
    expect(def?.endpoints.submitPath).toBe("/audio/transcriptions");
  });

  it("不使用固定官方地址：baseUrl 必填可编辑、定义里不带地址、密钥可空", () => {
    const baseUrl = def?.inputs.find((input) => input.key === "baseUrl");
    expect(baseUrl).toMatchObject({ required: true });
    expect(baseUrl && "fixed" in baseUrl ? baseUrl.fixed : undefined).not.toBe(true);
    expect(def?.endpoints.baseUrl).toBe("");
    expect(def?.inputs.find((input) => input.key === "apiKey")?.required).toBe(false);
  });

  it("模型 responseShape 为 text（未核实），内置目录没有任何 segments 声明", () => {
    expect(def?.models).toEqual([
      expect.objectContaining({
        kind: "transcription",
        modelName: "default",
        responseShape: "text",
      }),
    ]);
    const segments = BUILTIN_PROVIDERS.flatMap((provider) =>
      provider.models.filter(
        (model) => model.kind === "transcription" && model.responseShape === "segments",
      ),
    );
    expect(segments).toEqual([]);
  });
});
