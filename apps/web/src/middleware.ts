import { validateMutationMetadata } from "@/lib/server/requestSecurity";
import { type NextRequest, NextResponse } from "next/server";

/**
 * Per-request CSP nonce. Next.js App Router reads `x-nonce` from the forwarded
 * request headers and applies it to framework-injected inline <script> tags,
 * allowing us to drop 'unsafe-inline' from script-src entirely.
 */
function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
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
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", buildCsp(nonce));
  return response;
}

export const config = { matcher: "/:path*" };
