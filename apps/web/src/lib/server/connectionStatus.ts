import type { ProviderConfig, ProviderDef } from "@markartland/shared";

export type ConnectionModelKind = "text" | "image" | "video" | "tts";

export function providerForModelRef(
  kind: ConnectionModelKind,
  modelRef: string | null | undefined,
  configs: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  const enabled = configs.filter((config) => config.enabled);
  const parsed = parseModelRef(modelRef);
  if (parsed.providerId) {
    const config = enabled.find((candidate) => candidate.providerId === parsed.providerId);
    const def = defs.find((candidate) => candidate.id === parsed.providerId);
    if (config && def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  if (parsed.modelName) {
    for (const config of enabled) {
      const def = defs.find((candidate) => candidate.id === config.providerId);
      if (!def?.models.some((model) => model.kind === kind)) continue;
      const knownModel = def.models.some(
        (model) => model.kind === kind && model.modelName === parsed.modelName,
      );
      const enabledModel = config.enabledModels.includes(parsed.modelName);
      if (knownModel || enabledModel) return { def, config };
    }
  }
  return firstEnabledProvider(kind, enabled, defs);
}

function firstEnabledProvider(
  kind: ConnectionModelKind,
  enabled: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  for (const config of enabled) {
    const def = defs.find((candidate) => candidate.id === config.providerId);
    if (def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  return null;
}

function parseModelRef(modelRef: string | null | undefined): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf("::");
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + 2) || null,
  };
}
