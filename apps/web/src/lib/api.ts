import { activityKindForRequest, beginActivity } from "./client/activity";

/**
 * JSON is the default body encoding, but a `FormData` body must keep the
 * browser-generated multipart boundary: forcing our own Content-Type would
 * strip it and make the upload unparseable server-side (D-011 scope-aware 上传).
 */
function bodyHeaders(body: BodyInit | null | undefined, headers: HeadersInit | undefined) {
  if (body instanceof FormData) return { ...headers };
  return { "Content-Type": "application/json", ...headers };
}

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const method = rest.method ?? (json !== undefined ? "POST" : "GET");
  const activityKind = activityKindForRequest(path, method);
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(path, {
        ...rest,
        method,
        headers: bodyHeaders(rest.body, rest.headers),
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    } catch {
      // Server unreachable / network failure — fetch rejected without a Response.
      throw new Error("network_unreachable");
    }
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `request_failed_${res.status}`);
    return data;
  } finally {
    endActivity?.();
  }
}

// ---------------------------------------------------------------------------
// Typed request — preserves status / structured error body for callers that
// need to distinguish 401, 404, 409, 422, network failures, etc.
// ---------------------------------------------------------------------------

/** Structured failure carried when a request does not succeed. */
export type HttpFailure<E = unknown> = {
  status: number;
  body: E | null;
};

/** Discriminated union covering both success and structured failure paths. */
export type Result<T, E = unknown> = { ok: true; data: T } | { ok: false; failure: HttpFailure<E> };

/**
 * Categories of HTTP failures — plain string constants so callers can switch
 * over them without importing an enum.
 */
export type HttpErrorCategory =
  | "network_unreachable"
  | "invalid_body"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "validation_error"
  | "server_error"
  | "unknown";

/** Map an HTTP status code (or 0 for network failures) to its category. */
export function categorizeHttpStatus(status: number): HttpErrorCategory {
  switch (status) {
    case 0:
      return "network_unreachable";
    case 401:
      return "unauthorized";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 422:
      return "validation_error";
    default:
      if (status >= 500 && status < 600) return "server_error";
      return "unknown";
  }
}

/**
 * Like `api()` but returns a `Result` discriminated union instead of throwing.
 *
 * - 2xx → `{ ok: true, data: <parsed JSON as T> }`
 * - Non-2xx → `{ ok: false, failure: { status, body: <parsed JSON as E | null> } }`
 * - Network error (fetch rejected) → `{ ok: false, failure: { status: 0, body: null } }`
 * - AbortError → intentional cancel; treated the same as a network failure (no throw).
 * - JSON parse failure in 2xx → `{ ok: false, failure: { status: 0, body: null } }`
 * - JSON parse failure in non-2xx → `{ ok: false, failure: { status, body: null } }`
 *
 * Activity tracking behaves identically to `api()`.
 */
export async function requestJson<T, E = unknown>(
  url: string,
  options?: RequestInit & { json?: unknown },
): Promise<Result<T, E>> {
  const { json, ...rest } = options ?? {};
  const method = rest.method ?? (json !== undefined ? "POST" : "GET");
  const activityKind = activityKindForRequest(url, method);
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(url, {
        ...rest,
        method,
        headers: bodyHeaders(rest.body, rest.headers),
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    } catch (err: unknown) {
      // AbortError is an intentional cancel — don't treat as an error.
      if (err instanceof DOMException && err.name === "AbortError") {
        return { ok: false, failure: { status: 0, body: null } };
      }
      // Network unreachable / fetch threw without a response.
      return { ok: false, failure: { status: 0, body: null } };
    }

    // Try to parse the response body as JSON.
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      // Response wasn't valid JSON.
      if (res.ok) {
        // 2xx but body is not JSON → protocol-level failure.
        return { ok: false, failure: { status: 0, body: null } };
      }
      // Non-2xx with unparseable body — preserve the HTTP status.
      return { ok: false, failure: { status: res.status, body: null } };
    }

    if (res.ok) {
      return { ok: true, data: body as T };
    }
    return { ok: false, failure: { status: res.status, body: body as E } };
  } finally {
    endActivity?.();
  }
}
