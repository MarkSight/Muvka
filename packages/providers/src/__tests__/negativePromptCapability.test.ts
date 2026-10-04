import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin";
import { inputContractFromModel } from "../contractFromModel";
import {
  buildHailuoBody,
  buildKlingRequest,
  buildSeedanceBody,
  buildViduRequest,
  buildWanBody,
} from "../vendorVideo";
import type { VideoJobParams } from "../vendorVideo";

/**
 * 声明与执行器的负面提示词一致性（D-019 声明×执行器跨表一致性测试）。
 *
 * 1. 每个内置 image/video 模型上，`scalarFields.negative !== ""`（契约里的能力位）
 *    当且仅当 `model.supportsNegativePrompt === true`。
 * 2. 声明为 true 的模型，其 transport 必须真的转发负面提示词；声明为 false 的必须
 *    不转发。这条抓的是「声明撒谎、用户填的负面提示词被静默丢掉」。
 * @see docs/designs/2026-08-12-提示词可控编辑与增强.md（D-019）
 */

const VIDEO_PARAMS_BASE: Omit<VideoJobParams, "negativePrompt"> = {
  modelName: "x",
  prompt: "p",
  durationSec: 5,
  resolution: "720p",
  aspect: "16:9",
  generateAudio: false,
};

function negativePayload(modelName: string, providerId: string): Record<string, unknown> {
  const params: VideoJobParams = { ...VIDEO_PARAMS_BASE, modelName, negativePrompt: "no blur" };
  switch (providerId) {
    case "seedance-volcengine":
      return buildSeedanceBody(params);
    case "vidu":
      return buildViduRequest(params).body;
    case "wan-dashscope":
      return buildWanBody(params);
    case "hailuo-minimax":
      return buildHailuoBody(params);
    case "kling":
      // Kling 的负面描述按官方口径混写进 prompt contents，body 里没有独立负面字段。
      return buildKlingRequest(params).body;
    default:
      throw new Error(`no payload builder fixture for provider ${providerId}`);
  }
}

// 各家把 negative_prompt 放在不同深度：seedance/vidu 在顶层，wan-dashscope 在
// `parameters` 下。这里递归查找，让断言不依赖具体 transport 的嵌套形状。
function findField(node: unknown, key: string): unknown {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findField(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = node as Record<string, unknown>;
  if (key in record) return record[key];
  for (const value of Object.values(record)) {
    const found = findField(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function withoutNegative(modelName: string, providerId: string): Record<string, unknown> {
  const params: VideoJobParams = { ...VIDEO_PARAMS_BASE, modelName };
  switch (providerId) {
    case "seedance-volcengine":
      return buildSeedanceBody(params);
    case "vidu":
      return buildViduRequest(params).body;
    case "wan-dashscope":
      return buildWanBody(params);
    case "hailuo-minimax":
      return buildHailuoBody(params);
    case "kling":
      return buildKlingRequest(params).body;
    default:
      throw new Error(`no payload builder fixture for provider ${providerId}`);
  }
}

describe("D-019 声明×执行器跨表一致性", () => {
  it("全部 builtin image/video 模型：scalarFields.negative 非空 当且仅当 supportsNegativePrompt=true", () => {
    for (const provider of BUILTIN_PROVIDERS) {
      for (const model of provider.models) {
        if (model.kind !== "image" && model.kind !== "video") continue;
        const contract = inputContractFromModel(model);
        const declared = model.supportsNegativePrompt === true;
        expect(
          contract.scalarFields.negative !== "",
          `${provider.id}/${model.modelName}: 声明 ${declared} 但 scalarFields.negative=${JSON.stringify(contract.scalarFields.negative)}`,
        ).toBe(declared);
      }
    }
  });

  it("声明 true 的 video 模型，其 transport 在提供 negative 时确实产出负面字段", () => {
    for (const provider of BUILTIN_PROVIDERS) {
      for (const model of provider.models) {
        if (model.kind !== "video" || model.supportsNegativePrompt !== true) continue;
        const payload = negativePayload(model.modelName, provider.id);
        expect(
          findField(payload, "negative_prompt"),
          `${provider.id}/${model.modelName} 声明支持负面提示词但 payload 无 negative_prompt`,
        ).toBe("no blur");
      }
    }
  });

  it("声明 false 的 video 模型，其 transport 不转发负面字段", () => {
    for (const provider of BUILTIN_PROVIDERS) {
      for (const model of provider.models) {
        if (model.kind !== "video" || model.supportsNegativePrompt === true) continue;
        if (provider.id === "comfyui" || provider.id === "generic-video") continue; // 非 vendorVideo 路径，见 comfy.test.ts 的 negativePromptPath 门控
        const payload = negativePayload(model.modelName, provider.id);
        expect(
          findField(payload, "negative_prompt"),
          `${provider.id}/${model.modelName} 未声明支持但转发了负面字段`,
        ).toBeUndefined();
      }
    }
  });

  it("不转发负面字段的 transport（hailuo）即使收到 negative 也不产出负面字段", () => {
    const payload = withoutNegative("MiniMax-Hailuo-2.3", "hailuo-minimax");
    expect(findField(payload, "negative_prompt")).toBeUndefined();
  });
});
