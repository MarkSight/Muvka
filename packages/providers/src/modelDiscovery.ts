import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";

export interface DiscoveredProviderModel {
  kind: ModelKind;
  name: string;
  modelName: string;
  source: "remote" | "static";
  supportsVision?: boolean;
}

interface ModelListResponse {
  data?: Array<{ id?: unknown; name?: unknown }>;
}

export async function discoverProviderModels(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  kind: ModelKind,
  fetchFn: typeof fetch = fetch,
): Promise<DiscoveredProviderModel[]> {
  if (def.transport !== "openai_compatible") {
    return staticModels(def, kind);
  }

  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) return staticModels(def, kind);

  try {
    const response = await fetchFn(`${baseUrl}/models`, {
      headers: authHeaders(def, config),
    });
    if (!response.ok) return staticModels(def, kind);

    const body = (await response.json()) as ModelListResponse;
    const remote = (body.data ?? [])
      .map((entry) => (typeof entry.id === "string" ? entry.id : undefined))
      .filter((id): id is string => !!id?.trim())
      .map((id) => ({
        kind,
        name: id,
        modelName: id,
        source: "remote" as const,
      }));

    return remote.length > 0 ? remote : staticModels(def, kind);
  } catch {
    return staticModels(def, kind);
  }
}

function authHeaders(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
): Record<string, string> {
  const apiKey = config?.inputValues.apiKey?.trim();
  if (!apiKey) return {};
  return {
    [def.endpoints.authHeader || "Authorization"]:
      `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`,
  };
}

function staticModels(def: ProviderDef, kind: ModelKind): DiscoveredProviderModel[] {
  return def.models
    .filter((model) => model.kind === kind)
    .map((model) => ({
      kind,
      name: model.name,
      modelName: model.modelName,
      source: "static" as const,
      ...(model.kind === "text" && model.supportsVision ? { supportsVision: true } : {}),
    }));
}
