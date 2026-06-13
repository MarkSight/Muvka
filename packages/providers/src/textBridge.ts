import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import type { LanguageModel } from "ai";

/**
 * Resolve a Vercel AI SDK LanguageModel from a declarative provider config.
 * This is the only place text-model transports are constructed.
 */
export function resolveTextModel(
  def: ProviderDef,
  config: ProviderConfig,
  modelName: string,
): LanguageModel {
  const apiKey = config.inputValues.apiKey ?? "";
  const baseUrl = config.inputValues.baseUrl || def.endpoints.baseUrl;

  switch (def.transport) {
    case "anthropic": {
      const anthropic = createAnthropic({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) });
      return anthropic(modelName);
    }
    case "openai_compatible": {
      if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
      const provider = createOpenAICompatible({ name: def.id, apiKey, baseURL: baseUrl });
      return provider(modelName);
    }
    default:
      throw new Error(`Transport ${def.transport} does not serve text models`);
  }
}
