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
 * A task id that no real vendor job can collide with, for read-only probes.
 * Strictly NUMERIC: Vidu parses the id with `strconv.ParseInt` in its request
 * middleware, so a non-numeric sentinel is rejected as a body parse error
 * (400 CODEC) before the credential is ever evaluated — which would hide a bad
 * key behind a "reachable" verdict. `0` can never name a real task (ids start
 * at 1) and satisfies every vendor's numeric contract.
 */
const PROBE_SENTINEL_TASK_ID = "0";

/**
 * Cheap reachability probe per transport.
 *
 * Where the vendor exposes a read-only endpoint on the generation host, the
 * probe is a REAL request: it proves the host resolves, the credential is
 * accepted, and — crucially for the settings card — produces a verdict
 * (`connected` / `disconnected`) instead of an inconclusive "unknown".
 * Only transports with no such endpoint fall back to the configured-key
 * guess, which deliberately persists as "no verdict" (see
 * `storedTestOkForState`).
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

  /**
   * Build the auth header from the definition's own contract — vendors differ
   * (Ark/Vidu use `Authorization` with a `Bearer `/`Token ` prefix, MiniMax
   * uses `x-api-key` with none). Hard-coding `Authorization: Bearer` would
   * report a perfectly valid MiniMax key as rejected.
   */
  function authHeaders(): Record<string, string> | undefined {
    const apiKey = config.inputValues.apiKey?.replace(/^Bearer\s+/i, "").trim();
    if (!apiKey) return undefined;
    const header = def.endpoints.authHeader || "Authorization";
    const prefix = def.endpoints.authPrefix ?? "Bearer ";
    return { [header]: `${prefix}${apiKey}` };
  }

  async function ping(
    url: string,
    headers?: Record<string, string>,
    options: { treatAsReachable?: boolean } = {},
  ): Promise<ConnectionStatus> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetchImpl(url, { headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) return { ...base, state: "connected", detail: `${res.status}` };
      // 401/403 means the host answered and REJECTED the credential — a
      // genuine, actionable failure, not an unreachable server. This is
      // checked BEFORE the reachable-anyway fallback, because a rejected key
      // must never be reported as a working connection.
      if (res.status === 401 || res.status === 403) {
        return {
          ...base,
          state: "disconnected",
          detail: `credentials rejected (HTTP ${res.status})`,
        };
      }
      // Some read paths answer 4xx for "no such task" on a perfectly good
      // credential (a probe can never name a REAL task, so this is the
      // expected answer). The host resolved and did not reject the key, which
      // is exactly what the indicator needs to know.
      if (options.treatAsReachable) {
        return { ...base, state: "connected", detail: `reachable (HTTP ${res.status})` };
      }
      return { ...base, state: "disconnected", detail: `HTTP ${res.status}` };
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
      return ping(`${baseUrl}/models`, authHeaders());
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
      return ping(`${baseUrl}/v1/models`, authHeaders());
    }
    case "seedance_ark": {
      // Volcengine Ark serves an OpenAI-compatible /models listing on the
      // very same /api/v3 base the generation path uses. Verified live: 401
      // unauthenticated, never 404 — so 200 proves the key is accepted.
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/models`, authHeaders());
    }
    case "dashscope_video": {
      // The declared baseUrl is already `…/api/v1` (the generation surface),
      // and DashScope answers 401 InvalidApiKey there unauthenticated —
      // verified live. No /compatible-mode hop is needed.
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/models`, authHeaders());
    }
    case "vidu_video": {
      // Vidu's read path is `GET {baseUrl}/tasks/{id}/creations` and its id is
      // strictly numeric — a non-numeric sentinel fails body parsing with a
      // 400 before auth is even evaluated, which would mask a bad key. Use a
      // numeric sentinel. Verified live: an unknown id answers 400, a good
      // key answers 400 too, so only 401/403 (rejected credential) counts as
      // a failure and any other answer proves host + credential.
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/tasks/${PROBE_SENTINEL_TASK_ID}/creations`, authHeaders(), {
        // Vidu's 400 for "no such task" is a SUCCESS for reachability, not a
        // failure; only an auth rejection should read as disconnected.
        treatAsReachable: true,
      });
    }
    case "minimax_video": {
      // MiniMax's video query endpoint answers HTTP **200 with a
      // `base_resp.status_code: 1004` login failure** when the key is bad —
      // verified live. HTTP status alone would report a bad key as connected,
      // so probe `/v1/models` instead, which returns a real 401.
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/v1/models`, authHeaders());
    }
    case "openai_image": {
      // OpenAI-style image hosts (OpenAI Images, Volcengine Ark Seedream)
      // serve a model listing on the SAME base as the generation path, so this
      // is a real credential probe rather than a "configured" guess. This
      // matters for Ark especially: `/images/generations` is POST-only and
      // answers every unauthenticated request with a uniform 401, so only the
      // listing distinguishes "bad key" from "host reachable".
      if (!baseUrl) return { ...base, state: "disconnected", detail: "no base URL" };
      return ping(`${baseUrl}/models`, authHeaders());
    }
    case "generic_async_job": {
      // User-declared async endpoints advertise no listing and no read path
      // that is safe to guess at, so this transport keeps the inconclusive
      // verdict rather than inventing a probe.
      return config.inputValues.apiKey || baseUrl
        ? { ...base, state: "unknown", detail: "configured" }
        : { ...base, state: "disconnected", detail: "not configured" };
    }
    case "anthropic":
    case "minimax":
      // Deliberate no-probe: neither vendor documents a free read that would
      // not either burn quota or return a deliberately opaque 404, and an
      // authenticated ping would spend tokens. Stays inconclusive.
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
