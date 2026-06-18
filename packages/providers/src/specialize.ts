import type { ProviderDef } from "@markartland/shared";

/**
 * Return a ProviderDef whose `transport` and `endpoints` are specialized to one
 * of its models. A provider is the unit of configuration (shared credentials),
 * but each model may speak a different modality on its own transport/endpoint;
 * this collapses that per-model override down so the existing transport code —
 * which reads `def.transport` / `def.endpoints` — routes the right call without
 * any further changes. Falls back to the provider-level values when the model
 * declares no override, so single-modality providers are unaffected.
 */
export function specializeDefForModel(def: ProviderDef, modelName: string): ProviderDef {
  const model = def.models.find((m) => m.modelName === modelName) as
    | ((typeof def.models)[number] & {
        transport?: ProviderDef["transport"];
        endpoints?: ProviderDef["endpoints"];
      })
    | undefined;
  if (!model) return def;
  const transport = model.transport ?? def.transport;
  const endpoints = model.endpoints ? { ...def.endpoints, ...model.endpoints } : def.endpoints;
  if (transport === def.transport && endpoints === def.endpoints) return def;
  return { ...def, transport, endpoints };
}
