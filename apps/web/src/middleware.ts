import { validateMutationMetadata } from "@/lib/server/requestSecurity";
import { type NextRequest, NextResponse } from "next/server";

/**
 * Per-request CSP nonce. Next.js App Router reads the forwarded CSP header and
 * applies its nonce to framework-injected inline and external <script> tags,
 * allowing us to keep 'strict-dynamic' without 'unsafe-inline'.
 */
function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Next's dev server evaluates its HMR/refresh runtime with `eval`. Without this
 * the dev build loads its chunks and then dies on the first eval, React never
 * hydrates, and every control on the page is silently inert — the page looks
 * fine and simply does nothing. Production builds contain no eval, so the
 * shipped policy is unchanged.
 */
const DEV_SCRIPT_SRC = process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'";

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${DEV_SCRIPT_SRC}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
  ].join("; ");
}

export function middleware(request: NextRequest) {
  const error = validateMutationMetadata(request);
  if (error) {
    return NextResponse.json({ error: error.code }, { status: error.status });
  }

  const nonce = generateNonce();
  const csp = buildCsp(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = { matcher: "/:path*" };
