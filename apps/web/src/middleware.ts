import { validateMutationMetadata } from "@/lib/server/requestSecurity";
import { type NextRequest, NextResponse } from "next/server";
import {
  evaluateTrialDate,
  shouldEnforceTrial,
  trialErrorMessage,
} from "../../../scripts/trial-policy.mjs";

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

function expiredTrialResponse(request: NextRequest, code: string) {
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: code }, { status: 403 });
  }
  const message = trialErrorMessage(code);
  return new NextResponse(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MarkArtLand 试用版</title><body style="font-family:system-ui;padding:48px"><h1>试用期已结束</h1><p>${message}</p><code>${code}</code></body></html>`,
    { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

export function middlewareForEdition(
  request: NextRequest,
  edition: string | undefined,
  now = new Date(),
) {
  if (shouldEnforceTrial(edition)) {
    const trial = evaluateTrialDate(now);
    if (!trial.ok) return expiredTrialResponse(request, trial.code);
  }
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

export function middleware(request: NextRequest) {
  return middlewareForEdition(request, process.env.NEXT_PUBLIC_MARKARTLAND_EDITION);
}

export const config = { matcher: "/:path*" };
