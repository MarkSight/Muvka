export const API_MUTATION_MAX_BYTES = 32 * 1024 * 1024;
export const LOGIN_BODY_MAX_BYTES = 16 * 1024;
export const LOGIN_ATTEMPT_LIMIT = 5;
export const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

export type RequestSecurityError = {
  code: "invalid_host" | "invalid_origin" | "invalid_content_type" | "payload_too_large";
  status: 400 | 403 | 413;
};

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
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
  if (!Number.isFinite(contentLength) || contentLength < 0) {
    return { code: "payload_too_large", status: 413 };
  }
  if (contentLength > API_MUTATION_MAX_BYTES) {
    return { code: "payload_too_large", status: 413 };
  }

  const hasDeclaredBody = contentLength > 0 || request.headers.has("transfer-encoding");
  if (hasDeclaredBody && !request.headers.get("content-type")?.startsWith("application/json")) {
    return { code: "invalid_content_type", status: 400 };
  }
  return null;
}

export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new RequestBodyError("invalid_content_type", 400);
  }
  if (!request.body) throw new RequestBodyError("invalid_json", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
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
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new RequestBodyError("invalid_json", 400);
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

type AttemptState = { count: number; windowStartedAt: number };
const globalRef = globalThis as unknown as { __malLoginAttempts?: Map<string, AttemptState> };

function loginAttempts(): Map<string, AttemptState> {
  globalRef.__malLoginAttempts ??= new Map();
  return globalRef.__malLoginAttempts;
}

export function consumeLoginAttempt(key: string, timestamp = Date.now()): boolean {
  const attempts = loginAttempts();
  const current = attempts.get(key);
  if (!current || timestamp - current.windowStartedAt >= LOGIN_ATTEMPT_WINDOW_MS) {
    attempts.set(key, { count: 1, windowStartedAt: timestamp });
    return true;
  }
  if (current.count >= LOGIN_ATTEMPT_LIMIT) return false;
  current.count += 1;
  return true;
}

export function resetLoginAttempts(key: string): void {
  loginAttempts().delete(key);
}
