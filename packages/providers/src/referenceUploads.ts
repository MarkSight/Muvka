/**
 * 参考文件/技能上传能力的声明与构造：模型定义声明能不能上传，这里把它翻译成 SDK 的上传 API 对象。
 *
 * 数据来源：能力取自模型定义里的 `supportsFileUpload`/`supportsSkillUpload` 两个可选布尔值（D-020 的能力声明），
 * 不是运行时探测；本模块只读声明，不缓存、不落库，每次调用现算。
 *
 * 边界：只有 `anthropic` transport 真的能构造上传 API。声明为 true 但 transport 不在支持列表时，
 * `resolveProviderReferenceUploadApis` 返回 `{}`，调用方（`providerReferences`）会退化为 inline 发送，
 * 并把 `provider_file_upload_api_missing` 记到参考记录上——不会静默丢掉参考。
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";
import { specializeDefForModel } from "./specialize.js";

/** 可用的上传 API 句柄；字段缺失表示该 provider/模型没有这条上传通道。 */
export interface ProviderReferenceUploadApis {
  files?: unknown;
  skills?: unknown;
}

/** 上传能力声明：模型是否支持把参考文件、技能包上传到 provider 侧复用。 */
export interface ProviderReferenceCapabilities {
  fileUpload: boolean;
  skillUpload: boolean;
}

/**
 * 读取某个模型的上传能力声明。非 text 模型一律返回两个 false（上传只对文本模型有意义）。
 * 能力来源是模型定义上的可选布尔字段，声明缺失按 false 处理。
 */
export function providerReferenceCapabilities(
  providerDef: ProviderDef,
  modelName: string,
): ProviderReferenceCapabilities {
  const def = specializeDefForModel(providerDef, modelName);
  const model = def.models.find((candidate) => candidate.modelName === modelName);
  if (model?.kind === "text") {
    const textModel = model as typeof model & {
      supportsFileUpload?: boolean;
      supportsSkillUpload?: boolean;
    };
    return {
      fileUpload: textModel.supportsFileUpload === true,
      skillUpload: textModel.supportsSkillUpload === true,
    };
  }
  return { fileUpload: false, skillUpload: false };
}

/**
 * 构造该模型的上传 API 句柄。声明里两条能力都为 false 时直接返回 `{}`，不会去创建 SDK 客户端。
 *
 * 凭证与 baseUrl 与文本调用同一口径：`inputValues.apiKey` 加 `providerBaseUrl`（模型级 baseUrl 由
 * `specializeDefForModel` 折叠进来）。只有 `anthropic` transport 走这条路径，其余 transport 返回 `{}`。
 */
export function resolveProviderReferenceUploadApis(
  providerDef: ProviderDef,
  config: ProviderConfig,
  modelName: string,
): ProviderReferenceUploadApis {
  const def = specializeDefForModel(providerDef, modelName);
  const capabilities = providerReferenceCapabilities(providerDef, modelName);
  if (!capabilities.fileUpload && !capabilities.skillUpload) return {};

  switch (def.transport) {
    case "anthropic": {
      const apiKey = config.inputValues.apiKey ?? "";
      const baseUrl = providerBaseUrl(def, config);
      const anthropic = createAnthropic({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) });
      return {
        ...(capabilities.fileUpload ? { files: anthropic.files() } : {}),
        ...(capabilities.skillUpload ? { skills: anthropic.skills() } : {}),
      };
    }
    default:
      // 声明了能力但 transport 没有对应实现（目前只有 anthropic 有）：返回空对象，调用方按不支持降级处理。
      return {};
  }
}
