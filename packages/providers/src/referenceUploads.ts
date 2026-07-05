import { createAnthropic } from "@ai-sdk/anthropic";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";
import { specializeDefForModel } from "./specialize.js";

export interface ProviderReferenceUploadApis {
  files?: unknown;
  skills?: unknown;
}

export interface ProviderReferenceCapabilities {
  fileUpload: boolean;
  skillUpload: boolean;
}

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
      return {};
  }
}
