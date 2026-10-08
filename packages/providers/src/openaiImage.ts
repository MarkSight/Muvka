import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { joinProviderUrl, providerBaseUrl } from "./baseUrl.js";

/**
 * `openai_image` transport: the SYNCHRONOUS image-generation surface shared by
 * OpenAI Images and Volcengine Ark's Seedream/SeedEdit ("豆包图片") endpoints.
 *
 * Why this is NOT `generic_async_job`: that transport models a submit/poll
 * pair — it reads a job id out of the submit response and then loops on a poll
 * endpoint. Ark's `/images/generations` answers **200 with the finished image
 * URL inline** (`data[0].url`) and never mints a job id, so a submit/poll
 * provider pointed at it always fails at "Submit response missing job id".
 * The two shapes are structurally incompatible and need separate transports.
 *
 * Declarative definition contract (no vendor code executes):
 *   endpoints.baseUrl     — generation host, e.g. `https://ark.cn-beijing.volces.com/api/v3`
 *   endpoints.submitPath  — e.g. `/images/generations`
 *   endpoints.authHeader / authPrefix — e.g. `Authorization` / `Bearer `
 */

export interface OpenAiImageRequest {
  model: string;
  prompt: string;
  /** Vendor-native size token: Ark accepts `1K`/`2K`/`4K`; OpenAI accepts `1024x1024`. */
  size?: string;
  n?: number;
  /** Extra vendor-native passthrough (watermark, response_format, image refs…). */
  [key: string]: unknown;
}

export interface OpenAiImageResult {
  /** Direct URL(s) the vendor returned for the finished image(s). */
  urls: string[];
  /** Base64 payloads when the vendor answered with `b64_json` instead of a URL. */
  b64: string[];
  /** Vendor-reported size of the first image, when present. */
  size?: string;
  raw: Record<string, unknown>;
}

export class OpenAiImageRejectedError extends Error {
  readonly code = "provider_rejected";
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "OpenAiImageRejectedError";
    this.httpStatus = httpStatus;
  }
}

interface Resolved {
  baseUrl: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}

function resolve(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Resolved {
  // Routed through `providerBaseUrl` so a `fixed` baseUrl input keeps its
  // definition-owned value — a stale user-stored host must never win over the
  // vendor's official endpoint the definition hides the field for.
  const baseUrl = providerBaseUrl(def, config).replace(/\/$/, "");
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  const apiKey = (config.inputValues.apiKey ?? "").replace(/^Bearer\s+/i, "").trim();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    headers[def.endpoints.authHeader || "Authorization"] =
      `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`;
  }
  return { baseUrl, headers, fetchImpl, signal };
}

/**
 * Extract image payloads from a vendor response. Both vendors answer with the
 * OpenAI-shaped `{ data: [{ url }] }`, but Ark's older t2i surface and some
 * proxies have been seen to return a bare `{ url }` or `data[0].b64_json`, so
 * every documented shape is read rather than only the primary one.
 */
function readImages(data: Record<string, unknown>): {
  urls: string[];
  b64: string[];
  size?: string;
} {
  const urls: string[] = [];
  const b64: string[] = [];
  let size: string | undefined;

  const entries = Array.isArray(data.data) ? data.data : undefined;
  if (entries) {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.url === "string" && item.url.length > 0) urls.push(item.url);
      if (typeof item.b64_json === "string" && item.b64_json.length > 0) b64.push(item.b64_json);
      if (size === undefined && typeof item.size === "string") size = item.size;
    }
  }
  // Bare `{ url }` fallback.
  if (typeof data.url === "string" && data.url.length > 0) urls.push(data.url);
  if (size === undefined && typeof data.size === "string") size = data.size;

  return { urls, b64, size };
}

/**
 * Run one synchronous image generation. Unlike `runAsyncJobTransport` there is
 * no submission-unknown ambiguity to reconcile: an accepted request either
 * answered with a finished image or failed, and a transport-level error is
 * reported as-is because a synchronous call that never got a response cannot
 * have been billed twice by a retry loop this function does not run.
 */
export async function runOpenAiImage(
  def: ProviderDef,
  config: ProviderConfig,
  request: OpenAiImageRequest,
  deps: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<OpenAiImageResult> {
  const r = resolve(def, config, deps.fetchImpl ?? fetch, deps.signal);
  const path = def.endpoints.submitPath || "/images/generations";
  // 剥重拼接：Base URL 被粘成完整端点时不再重复 submitPath（2026-10-08 事故）。
  const res = await r.fetchImpl(joinProviderUrl(r.baseUrl, path), {
    method: "POST",
    headers: r.headers,
    body: JSON.stringify(request),
    ...(r.signal ? { signal: r.signal } : {}),
  });

  const text = await res.text();
  if (!res.ok) {
    // The vendor's own error body is far more actionable than a bare status —
    // Ark answers `{"error":{"code":"InvalidEndpointOrModel.NotFound",…}}` for
    // a mistyped model id, which is exactly what the user needs to see.
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string; code?: string } | string };
      const err = parsed.error;
      if (typeof err === "string") message = err;
      else if (err?.message) message = err.message;
    } catch {
      // Non-JSON error body: keep the raw text.
    }
    throw new OpenAiImageRejectedError(
      `Image generation failed (${res.status}): ${message.slice(0, 500)}`,
      res.status,
    );
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new OpenAiImageRejectedError("Image generation returned a non-JSON body", res.status);
  }

  const { urls, b64, size } = readImages(body);
  if (urls.length === 0 && b64.length === 0) {
    throw new OpenAiImageRejectedError(
      "Image generation succeeded but returned no image URL",
      res.status,
    );
  }
  return { urls, b64, ...(size ? { size } : {}), raw: body };
}
