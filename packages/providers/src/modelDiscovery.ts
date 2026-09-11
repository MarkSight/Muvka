import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";

export interface DiscoveredProviderModel {
  kind: ModelKind;
  name: string;
  modelName: string;
  source: "remote" | "static";
  supportsVision?: boolean;
}

/** Host-side ceilings for one remote discovery response. */
export const MAX_DISCOVERED_MODELS = 2000;
export const MAX_DISCOVERED_MODEL_ID_LENGTH = 256;

export type ModelDiscoveryFailureCode =
  | "discovery_unreachable"
  | "discovery_auth_failed"
  | "discovery_malformed_response"
  | "discovery_empty_response";

/**
 * Explicit discovery failure — surfaced to the user instead of a silent static
 * fallback. Only HTTP 404/405 ("this endpoint has no discovery") falls back to
 * the provider's declared static capabilities; auth errors, timeouts and
 * malformed payloads must never masquerade as a successful listing (D-004).
 */
export class ModelDiscoveryError extends Error {
  constructor(
    readonly code: ModelDiscoveryFailureCode,
    readonly detail: string = "",
  ) {
    super(code);
  }
}

interface ModelListResponse {
  data?: unknown;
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

  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}/models`, {
      headers: authHeaders(def, config),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ModelDiscoveryError(
      "discovery_unreachable",
      error instanceof Error ? error.message : "unreachable",
    );
  }
  if (response.status === 404 || response.status === 405) return staticModels(def, kind);
  if (!response.ok) {
    throw new ModelDiscoveryError(
      response.status === 401 || response.status === 403
        ? "discovery_auth_failed"
        : "discovery_unreachable",
      `HTTP ${response.status}`,
    );
  }

  let body: ModelListResponse;
  try {
    body = (await response.json()) as ModelListResponse;
  } catch {
    throw new ModelDiscoveryError("discovery_malformed_response", "invalid JSON");
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    throw new ModelDiscoveryError("discovery_malformed_response", "missing data array");
  }

  // Known cross-modal models declared by this provider must never leak into a
  // text (or any other kind) listing.
  const crossModal = new Set(
    def.models.filter((model) => model.kind !== kind).map((model) => model.modelName),
  );
  const seen = new Set<string>();
  const remote: DiscoveredProviderModel[] = [];
  for (const entry of body.data) {
    const id =
      entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
        ? (entry as { id: string }).id.trim()
        : "";
    if (!id || id.length > MAX_DISCOVERED_MODEL_ID_LENGTH) continue;
    if (crossModal.has(id) || seen.has(id)) continue;
    seen.add(id);
    remote.push({ kind, name: id, modelName: id, source: "remote" });
    if (remote.length >= MAX_DISCOVERED_MODELS) break;
  }

  if (remote.length === 0) {
    throw new ModelDiscoveryError("discovery_empty_response", "no usable model ids");
  }
  return remote;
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
