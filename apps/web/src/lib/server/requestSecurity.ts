export const API_MUTATION_MAX_BYTES = 32 * 1024 * 1024;
export const LOGIN_BODY_MAX_BYTES = 16 * 1024;
export const LOGIN_ATTEMPT_LIMIT = 5;
export const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

export type RequestSecurityError = {
  code: "invalid_host" | "invalid_origin" | "invalid_content_type" | "payload_too_large";
  status: 400 | 403 | 413;
};

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * The app has no CSRF token scheme for mutations, so "only loopback can reach
 * this server" is the actual CSRF boundary. A remote deployment (e.g. behind
 * a private, ACL'd network like Tailscale) needs a wider trust set, but that
 * must be an explicit operator opt-in — never a default — or this stops being
 * a security boundary at all. MARKARTLAND_ALLOWED_HOSTS is a comma-separated
 * hostname allowlist (no scheme/port) for exactly that opt-in; unset, behavior
 * is unchanged from loopback-only.
 */
function allowedRemoteHosts(): ReadonlySet<string> {
  const raw = process.env.MARKARTLAND_ALLOWED_HOSTS ?? "";
  return new Set(
    raw
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  );
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") return true;
  return allowedRemoteHosts().has(hostname);
}

function parseHost(value: string): URL | null {
  try {
    return new URL(`http://${value}`);
  } catch {
    return null;
  }
}

export function validateMutationMetadata(request: Request): RequestSecurityError | null {
  if (!MUTATION_METHODS.has(request.method.toUpperCase())) return null;
  const requestUrl = new URL(request.url);
  const hostHeader = request.headers.get("host");
  const parsedHost = hostHeader ? parseHost(hostHeader) : requestUrl;
  if (!parsedHost || !isLoopbackHost(parsedHost.hostname)) {
    return { code: "invalid_host", status: 403 };
  }

  const origin = request.headers.get("origin");
  if (origin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return { code: "invalid_origin", status: 403 };
    }
    if (
      !isLoopbackHost(parsedOrigin.hostname) ||
      parsedOrigin.port !== requestUrl.port ||
      parsedOrigin.protocol !== requestUrl.protocol
    ) {
      return { code: "invalid_origin", status: 403 };
    }
  } else if (request.headers.has("sec-fetch-site")) {
    return { code: "invalid_origin", status: 403 };
  }

  const lengthHeader = request.headers.get("content-length");
  const contentLength = lengthHeader ? Number(lengthHeader) : 0;
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    return { code: "payload_too_large", status: 413 };
  }
  if (contentLength > API_MUTATION_MAX_BYTES) {
    return { code: "payload_too_large", status: 413 };
  }

  const hasDeclaredBody = contentLength > 0 || request.headers.has("transfer-encoding");
  const contentType = request.headers.get("content-type") ?? "";
  const acceptsBody =
    contentType.startsWith("application/json") || contentType.startsWith("multipart/form-data");
  if (hasDeclaredBody && !acceptsBody) {
    return { code: "invalid_content_type", status: 400 };
  }
  return null;
}

export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new RequestBodyError("invalid_content_type", 400);
  }
  const bytes = await readBodyBytes(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new RequestBodyError("invalid_json", 400);
  }
}

/** Read multipart through the same bounded stream path as JSON mutations. */
export async function readFormDataBody(
  request: Request,
  maxBytes = API_MUTATION_MAX_BYTES,
): Promise<FormData> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data")) {
    throw new RequestBodyError("invalid_content_type", 400);
  }
  const bytes = await readBodyBytes(request, maxBytes);
  const body = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Response(body, { headers: { "content-type": contentType } }).formData();
}

async function readBodyBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) throw new RequestBodyError("invalid_json", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Drain the remainder instead of cancelling: cancel races undici's
      // FormData source, which can enqueue after the controller is already
      // closed and surface an ERR_INVALID_STATE unhandled rejection. Draining
      // discards without accumulating, so memory stays bounded by maxBytes.
      while (true) {
        const next = await reader.read();
        if (next.done) break;
      }
      throw new RequestBodyError("payload_too_large", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Route-friendly bounded JSON reader. Invalid or oversized bodies become the
 * same invalid-input value the legacy routes already returned, while the
 * stream is always capped before JSON parsing can allocate an unbounded body.
 */
export async function readJsonBodyOrNull(
  request: Request,
  maxBytes = API_MUTATION_MAX_BYTES,
): Promise<unknown> {
  try {
    // Keep direct route invocation and older API clients compatible when they
    // omit Content-Type; the middleware still rejects a declared non-JSON
    // body before this helper is reached in production.
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType || contentType.startsWith("text/plain")) {
      const bytes = await readBodyBytes(request, maxBytes);
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    return await readJsonBody(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyError || error instanceof SyntaxError) return null;
    throw error;
  }
}

export class RequestBodyError extends Error {
  constructor(
    readonly code: "invalid_content_type" | "invalid_json" | "payload_too_large",
    readonly status: 400 | 413,
  ) {
    super(code);
  }
}

/** Extract client IP from a Next.js request (loopback-only app). */
export function clientIp(req: Request): string {
  // The application is loopback-only. Forwarded headers are caller
  // controlled unless an operator explicitly places a trusted proxy in front
  // of it, so they must not silently become a rate-limit bypass.
  if (process.env.MARKARTLAND_TRUST_PROXY !== "1") return "127.0.0.1";
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "127.0.0.1"
  );
}
