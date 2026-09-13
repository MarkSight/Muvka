import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";

export type ConnectionState = "connected" | "disconnected" | "unknown";

export interface ConnectionStatus {
  providerId: string;
  providerName: string;
  state: ConnectionState;
  detail: string;
}

/**
 * Stored `lastTestOk` verdict for a connection-test outcome. "unknown" is NOT
 * "disconnected": an inconclusive probe (configured remote we deliberately
 * don't ping) must persist as null — no verdict — never as a failure, or the
 * settings UI and status lights would report a working connection as broken.
 */
export function storedTestOkForState(state: ConnectionState): boolean | null {
  if (state === "connected") return true;
  if (state === "disconnected") return false;
  return null;
}

/**
 * Cheap reachability probe per transport. Local servers (LM Studio, ComfyUI)
 * get a real HTTP ping; remote API providers report "unknown" rather than
 * burning quota — a configured key is treated as good enough for the
 * indicator until a real call proves otherwise.
 */
export async function checkConnection(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
  // Generous default: local servers may live on a slow/remote link (e.g. a
  // ComfyUI box reached over Tailscale), where a 2s probe spuriously reports
  // "disconnected". 10s tolerates a sluggish first response without hanging
  // the sidebar indefinitely.
  timeoutMs = 10000,
): Promise<ConnectionStatus> {
  const base = { providerId: def.id, providerName: def.name };
  const baseUrl = providerBaseUrl(def, config);

  async function ping(url: string, headers?: Record<string, string>): Promise<ConnectionStatus> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetchImpl(url, { headers, signal: controller.signal });
      clearTimeout(timer);
      return res.ok
        ? { ...base, state: "connected", detail: `${res.status}` }
        : { ...base, state: "disconnected", detail: `HTTP ${res.status}` };
    } catch (err) {
      return {
        ...base,
        state: "disconnected",
        detail: err instanceof Error ? err.message : "unreachable",
      };
    }
  }

  switch (def.transport) {
    case "openai_compatible": {
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      const headers = config.inputValues.apiKey
        ? { Authorization: `Bearer ${config.inputValues.apiKey}` }
        : undefined;
      return ping(`${baseUrl}/models`, headers);
    }
    case "comfyui": {
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/system_stats`);
    }
    case "generic_tts": {
      // Self-hosted TTS servers (vLLM-Omni and similar) speak the same
      // OpenAI-compatible surface as text models, so /v1/models is a real,
      // audio-free reachability probe rather than the "configured" guess
      // below — this is what the deployed Qwen3-TTS builtin actually is.
      // Unlike openai_compatible, this transport's baseUrl input excludes
      // /v1 (endpoints.submitPath carries it: "/v1/audio/speech").
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      const headers = config.inputValues.apiKey
        ? { Authorization: `Bearer ${config.inputValues.apiKey}` }
        : undefined;
      return ping(`${baseUrl}/v1/models`, headers);
    }
    case "anthropic":
    case "minimax":
      return config.inputValues.apiKey
        ? { ...base, state: "unknown", detail: "key configured" }
        : { ...base, state: "disconnected", detail: "no API key" };
    default:
      return config.inputValues.apiKey || baseUrl
        ? { ...base, state: "unknown", detail: "configured" }
        : { ...base, state: "disconnected", detail: "not configured" };
  }
}
