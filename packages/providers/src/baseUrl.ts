import type { ModelDef, ProviderConfig, ProviderDef } from "@markartland/shared";

/**
 * Resolve a model's base URL. A model with its own `endpoints.baseUrl` (e.g.
 * MiniMax H3 ref2va's dedicated ComfyUI instance on a different port from the
 * provider's default) runs on the SAME host as the connection's configured
 * baseUrl but a different port, so we splice that model's port onto the
 * user's configured host rather than either blindly using the connection's
 * baseUrl (which would send this model's traffic to the wrong instance) or
 * the model's own baseUrl literally (which is only a same-host-as-provider
 * placeholder, e.g. 127.0.0.1, not the user's actual reachable host).
 */
export function providerBaseUrl(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  model?: Pick<ModelDef, "endpoints"> | null,
) {
  // A `fixed` baseUrl input (the cloud vendors' official endpoint) is owned by
  // the definition: a stale user-stored value from before the field was hidden
  // must never win over it.
  const fixedBaseUrl = def.inputs.some((input) => input.key === "baseUrl" && input.fixed);
  const userBaseUrl = fixedBaseUrl ? undefined : config?.inputValues.baseUrl;
  const modelBaseUrl = model?.endpoints?.baseUrl;
  if (modelBaseUrl && userBaseUrl) {
    try {
      const modelUrl = new URL(modelBaseUrl);
      const merged = new URL(userBaseUrl);
      merged.port = modelUrl.port;
      return normalizeProviderBaseUrl(def, merged.toString());
    } catch {
      // Either URL failed to parse (e.g. a relative/placeholder value) —
      // fall through to the precedence below instead of merging blindly.
    }
  }
  const raw = modelBaseUrl || userBaseUrl || def.endpoints.baseUrl;
  return normalizeProviderBaseUrl(def, raw);
}

export function normalizeProviderBaseUrl(def: ProviderDef, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (def.transport === "openai_compatible" && def.id === "lmstudio") {
    try {
      const url = new URL(trimmed);
      if (url.pathname === "" || url.pathname === "/") {
        url.pathname = "/v1";
        return url.toString().replace(/\/+$/, "");
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}
