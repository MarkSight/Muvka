/**
 * Provider 连接状态探测：回答「这个连接现在能不能用」，以及「用户手填的模型 id 服务端是否真的有」。
 *
 * 边界：只发查询类请求（`/models`、`/system_stats` 一类），不触发任何生成调用、不消耗额度。
 * 两个入口分工不同——`checkConnection` 验凭证与主机，`probeProviderModel` 验具体模型 id（base URL 可达
 * 但模型名拼错是常见故障）。`unknown` 表示没探测出结论，不是失败，两个 API 都按此语义处理。
 * 凭证：本模块只读 `config.inputValues`，不解析 `secret://` 引用；调用方必须传解引用后的明文，
 *   否则探测会用引用串当 bearer token，把正常连接判成断开（见 `apps/web/src/app/api/status/connections/route.test.ts`）。
 */

import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";

/**
 * 探测得到的三态。`unknown` 与 `disconnected` 不是一回事：配置齐全但故意不探测的远端
 * provider 归 `unknown`，只有明确的失败证据才归 `disconnected`。
 */
export type ConnectionState = "connected" | "disconnected" | "unknown";

/** 一次连接探测的结果；`detail` 是给人看的简短原因（HTTP 状态或传输错误文本）。 */
export interface ConnectionStatus {
  providerId: string;
  providerName: string;
  state: ConnectionState;
  detail: string;
}

/**
 * 把探测状态落库时用的 `lastTestOk` 判定：连接为 true，断开为 false，无法判定为 null。
 *
 * `unknown` 不等于失败：探测不到结论的远端若写成 false，设置页与状态灯会把一个正常连接
 * 长期显示为故障。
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
 * 按 transport 选一种廉价可达性探测。
 *
 * 厂商在生成同域暴露只读探测点时，探测发一次真实请求：证明域名可达、凭据被接受，
 * 并给设置卡片一个明确结论（`connected` / `disconnected`），而不是含糊的 "unknown"。
 * 没有探测点的 transport 才回退到「有没有 key」的推断，并保持 "未测试" 状态
 * （见 `storedTestOkForState`）。
 *
 * 传入的 `config` 必须是凭证已解引用的副本，见文件头。`fetchImpl` 供测试注入；`timeoutMs` 只作用于单次请求。
 */
export async function checkConnection(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
  // 默认给得宽松：本机服务可能挂在慢链路上（例如经 Tailscale 访问的 ComfyUI），2 秒探测会误报断开；
  // 10 秒能容忍慢响应，又不会把侧栏卡死。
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

  // 单次探测：非 2xx 记 HTTP 状态，传输异常记异常消息；超时也走异常分支（AbortController 触发的 abort）。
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
      // 自建 TTS 服务（vLLM-Omni 一类）与文本模型共用 OpenAI 兼容面，所以 /v1/models 是真实的去音频探测，
      // 而不是下面那种「配好就算」的推断——内置的 Qwen3-TTS 就是这种部署。
      // 与 openai_compatible 不同的是：这个 transport 的 baseUrl 输入不含 /v1（/v1 由
      // endpoints.submitPath 带着，即 "/v1/audio/speech"）。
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
    // 这两个 transport 没有便宜的探测端点：有 key 算待验证（unknown），没 key 才算断开。
    case "anthropic":
    case "minimax":
      // Deliberate no-probe: neither vendor documents a free read that would
      // not either burn quota or return a deliberately opaque 404, and an
      // authenticated ping would spend tokens. Stays inconclusive.
      return config.inputValues.apiKey
        ? { ...base, state: "unknown", detail: "key configured" }
        : { ...base, state: "disconnected", detail: "no API key" };
    default:
      // 其余 transport 只要能定位到主机或凭证就归 unknown，两者都没有才算断开。
      return config.inputValues.apiKey || baseUrl
        ? { ...base, state: "unknown", detail: "configured" }
        : { ...base, state: "disconnected", detail: "not configured" };
  }
}

/**
 * 模型探测失败的分类，供设置页给出可操作的提示。
 * `no_endpoint` 是本地可判定的问题；`auth_failed`/`not_found` 来自 HTTP 状态；
 * `unreachable` 覆盖传输异常与其余非 2xx。
 */
export type ModelProbeFailureCode =
  | "model_probe_no_endpoint"
  | "model_probe_auth_failed"
  | "model_probe_not_found"
  | "model_probe_unreachable";

/** 一次模型探测的结果；成功时 `code` 为 null，失败时 `httpStatus` 可能为 null（没拿到响应）。 */
export interface ModelProbeResult {
  ok: boolean;
  /** 成功时为 null。 */
  code: ModelProbeFailureCode | null;
  /** 端点有响应时的 HTTP 状态；传输层失败为 null。 */
  httpStatus: number | null;
  /** 可展示、可检索的原因文本（HTTP 状态或传输错误消息）。 */
  detail: string;
  /** 端点返回模型清单时列出它实际提供的模型名。 */
  listedModelNames?: string[];
}

/**
 * 探测单个模型是否由该连接的服务端提供。
 *
 * 与 `checkConnection` 的分工：后者证明凭证与主机可用，这里证明用户手填的模型 id 真的在服务端存在
 * ——手工模型编辑器必须分别回答这两个问题（base URL 完全可达、模型 id 拼错，是很常见的组合）。
 *
 * 只有真的暴露模型清单的 transport 能探测：非清单型 transport 直接返回 `model_probe_not_found`，
 * 因为此时「模型不在清单里」和「这个端点没有清单可查」无法区分；后一种情况下主机的可达性已经由
 * `checkConnection` 回答，这里绝不伪造成功。同理，HTTP 404/405 也归 `model_probe_not_found`。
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

  // 与 `discoverProviderModels` 同一口径：只有 openai_compatible 与自建 TTS（同一套 /v1 面）会列出模型。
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
