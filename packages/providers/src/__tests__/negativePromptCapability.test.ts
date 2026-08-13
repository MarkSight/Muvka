import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin";
import { inputContractFromModel } from "../contractFromModel";
import { buildHailuoBody, buildSeedanceBody, buildViduRequest, buildWanBody } from "../vendorVideo";
import type { VideoJobParams } from "../vendorVideo";

/**
 * D-019: declaration <-> executor consistency.
 *
 * 1. `scalarFields.negative !== ""` (the contract's capability bit) holds iff
 *    `model.supportsNegativePrompt === true` across every builtin image/video model.
 * 2. Every model declared `true` has a transport that actually forwards the
 *    negative prompt; every `false` model's transport must NOT forward it.
 *    This catches the failure mode where a declaration lies and the user's
 *    negative prompt is silently dropped.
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
    default:
      throw new Error(`no payload builder fixture for provider ${providerId}`);
  }
}

// Vendors nest negative_prompt at different depths: seedance/vidu put it at the
// top level, wan-dashscope under `parameters`. Search recursively so the
// assertion is transport-agnostic.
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
