import type { ProviderConfig, ProviderDef } from "@markartland/shared";

export function providerBaseUrl(def: ProviderDef, config: ProviderConfig | null | undefined) {
  const raw = config?.inputValues.baseUrl || def.endpoints.baseUrl;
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
