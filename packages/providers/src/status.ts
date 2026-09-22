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

/** How a model probe reached (or failed to reach) the model's own endpoint. */
export type ModelProbeFailureCode =
  | "model_probe_no_endpoint"
  | "model_probe_auth_failed"
  | "model_probe_not_found"
  | "model_probe_unreachable";

export interface ModelProbeResult {
  ok: boolean;
  /** Null on success. */
  code: ModelProbeFailureCode | null;
  /** HTTP status when the endpoint answered at all; null for transport failures. */
  httpStatus: number | null;
  /** Reachable, machine-readable detail (an HTTP status or a transport message). */
  detail: string;
  /** Models this endpoint advertised, when it answered with a listing. */
  listedModelNames?: string[];
}

/**
 * Probe ONE model against the connection's endpoint.
 *
 * `checkConnection` proves the CREDENTIAL and the HOST; this proves that a model
 * the user typed by hand is really served there — the two questions the manual
 * model editor has to answer separately (a base URL can be perfectly reachable
 * while the model id is a typo).
 *
 * Only a transport that actually exposes a model listing can be probed: HTTP
 * 404/405 is reported as `model_probe_not_found`, which covers both "the model
 * is not in the listing" and "this endpoint has no listing to check against",
 * and in the latter case the reachability of the host already answered
 * `ok: false` — never a fabricated success.
 */
export async function probeProviderModel(
  def: ProviderDef,
  config: ProviderConfig,
  modelName: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10000,
): Promise<ModelProbeResult> {
  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) {
    return {
      ok: false,
      code: "model_probe_no_endpoint",
      httpStatus: null,
      detail: "no base URL",
    };
  }

  const headers: Record<string, string> = {};
  const apiKey = config.inputValues.apiKey?.trim();
  if (apiKey) {
    headers[def.endpoints.authHeader || "Authorization"] =
      `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`;
  }

  // Mirrors `discoverProviderModels`: only openai_compatible (and the
  // self-hosted TTS transport, which speaks the same /v1 surface) list models.
  const listingUrl = def.transport === "generic_tts" ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
  const canList = def.transport === "openai_compatible" || def.transport === "generic_tts";
  if (!canList) {
    return {
      ok: false,
      code: "model_probe_not_found",
      httpStatus: null,
      detail: `${def.transport} exposes no model listing`,
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(listingUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      code: "model_probe_unreachable",
      httpStatus: null,
      detail: error instanceof Error ? error.message : "unreachable",
    };
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: "model_probe_auth_failed",
      httpStatus: response.status,
      detail: `HTTP ${response.status}`,
    };
  }
  if (response.status === 404 || response.status === 405) {
    return {
      ok: false,
      code: "model_probe_not_found",
      httpStatus: response.status,
      detail: `HTTP ${response.status}`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: "model_probe_unreachable",
      httpStatus: response.status,
      detail: `HTTP ${response.status}`,
    };
  }

  let body: { data?: unknown };
  try {
    body = (await response.json()) as { data?: unknown };
  } catch {
    return {
      ok: false,
      code: "model_probe_not_found",
      httpStatus: response.status,
      detail: "listing is not JSON",
    };
  }

  const listed = Array.isArray(body?.data)
    ? body.data
        .map((entry) =>
          entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
            ? (entry as { id: string }).id.trim()
            : "",
        )
        .filter((id) => id.length > 0)
    : [];
  const target = modelName.trim();
  if (!listed.includes(target)) {
    return {
      ok: false,
      code: "model_probe_not_found",
      httpStatus: response.status,
      detail: `${target} is not in the listing`,
      listedModelNames: listed,
    };
  }
  return {
    ok: true,
    code: null,
    httpStatus: response.status,
    detail: `${target} is served`,
    listedModelNames: listed,
  };
}
