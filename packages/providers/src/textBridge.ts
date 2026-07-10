import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import type { LanguageModel } from "ai";
import { providerBaseUrl } from "./baseUrl.js";
import { specializeDefForModel } from "./specialize.js";

/**
 * Resolve a Vercel AI SDK LanguageModel from a declarative provider config.
 * This is the only place text-model transports are constructed.
 */
export function resolveTextModel(
  providerDef: ProviderDef,
  config: ProviderConfig,
  modelName: string,
  fetchImpl?: typeof fetch,
): LanguageModel {
  // A multimodal provider may serve text on a different transport/endpoint than
  // its image/video models; specialize to this model before reading either.
  const def = specializeDefForModel(providerDef, modelName);
  const apiKey = config.inputValues.apiKey ?? "";
  const baseUrl = providerBaseUrl(def, config);

  switch (def.transport) {
    case "anthropic": {
      const anthropic = createAnthropic({
        apiKey,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      return anthropic(modelName);
    }
    case "openai_compatible": {
      if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
      const provider = createOpenAICompatible({
        name: def.id,
        apiKey,
        baseURL: baseUrl,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      return provider(modelName);
    }
    default:
      throw new Error(`Transport ${def.transport} does not serve text models`);
  }
}
