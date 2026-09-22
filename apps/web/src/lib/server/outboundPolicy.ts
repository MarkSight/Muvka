import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

export type OutboundPurpose = "provider" | "remote_media";

export class OutboundPolicyError extends Error {
  constructor(readonly code: "url_invalid" | "url_forbidden" | "redirect_limit") {
    super(code);
  }
}

type LookupAddress = { address: string; family: number };
type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

export async function assertSafeOutboundUrl(
  raw: string,
  purpose: OutboundPurpose,
  lookupFn: LookupFn = async (hostname) => lookup(hostname, { all: true }),
  allowedPrivateOrigins: string[] = [],
): Promise<URL> {
  return (await resolveSafeOutboundTarget(raw, purpose, lookupFn, allowedPrivateOrigins)).url;
}

export async function resolveSafeOutboundTarget(
  raw: string,
  purpose: OutboundPurpose,
  lookupFn: LookupFn = async (hostname) => lookup(hostname, { all: true }),
  allowedPrivateOrigins: string[] = [],
): Promise<{ url: URL; pinnedAddress?: LookupAddress }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundPolicyError("url_invalid");
  }
  if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password) {
    throw new OutboundPolicyError("url_forbidden");
  }
  if (purpose === "provider" || allowedPrivateOrigins.includes(url.origin)) return { url };

  if (process.env.VITEST && url.hostname.endsWith(".test")) return { url };

  const literalFamily = isIP(url.hostname);
  const addresses = literalFamily
    ? [{ address: url.hostname, family: literalFamily }]
    : await lookupFn(url.hostname);
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new OutboundPolicyError("url_forbidden");
  }
  return { url, pinnedAddress: addresses[0] };
}

export async function fetchWithOutboundPolicy(
  raw: string,
  options: {
    purpose: OutboundPurpose;
    init?: RequestInit;
    signal?: AbortSignal;
    /** Pass null when the caller's signal already owns the request deadline. */
    timeoutMs?: number | null;
    maxRedirects?: number;
    fetchImpl?: typeof fetch;
    lookupFn?: LookupFn;
    allowedPrivateOrigins?: string[];
  },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeout =
    options.timeoutMs === null ? null : AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const callerSignal = options.signal ?? options.init?.signal;
  const signal = callerSignal
    ? timeout
      ? AbortSignal.any([callerSignal, timeout])
      : callerSignal
    : timeout;
  let current = raw;

  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    const target = await resolveSafeOutboundTarget(
      current,
      options.purpose,
      options.lookupFn,
      options.allowedPrivateOrigins,
    );
    const url = target.url;
    const init = { ...options.init, redirect: "manual" as const, signal };
    const response =
      !options.fetchImpl && target.pinnedAddress
        ? await fetchPinnedAddress(url, init, target.pinnedAddress)
        : await fetchImpl(url, init);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirect === maxRedirects) throw new OutboundPolicyError("redirect_limit");
    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel().catch(() => {});
    const next = new URL(location, url);
    // Provider requests carry credentials and prompts. Redirects may only
    // reuse those values within the same origin.
    if (options.purpose === "provider" && next.origin !== url.origin) {
      throw new OutboundPolicyError("url_forbidden");
    }
    current = next.toString();
  }
  throw new OutboundPolicyError("redirect_limit");
}

export const providerPolicyFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return fetchWithOutboundPolicy(url, {
    purpose: "provider",
    init,
    // AI SDK model calls pass the LLM execution deadline through init.signal
    // (an idle-window abort controller, not a fixed timer — see
    // packages/agent/src/session.ts). Do not replace that with outbound
    // policy's 30s default.
    ...(init?.signal ? { timeoutMs: null } : {}),
  });
};

async function fetchPinnedAddress(
  url: URL,
  init: RequestInit,
  pinned: LookupAddress,
): Promise<Response> {
  if (init.body && typeof init.body !== "string" && !ArrayBuffer.isView(init.body)) {
    throw new OutboundPolicyError("url_forbidden");
  }
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  return new Promise<Response>((resolveResponse, rejectResponse) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: init.method ?? "GET",
        headers,
        signal: init.signal ?? undefined,
        ...(url.protocol === "https:" ? { servername: url.hostname } : {}),
        lookup: (_hostname, _options, callback) => {
          callback(null, pinned.address, pinned.family as 4 | 6);
        },
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else if (value !== undefined) {
            responseHeaders.set(key, value);
          }
        }
        const status = incoming.statusCode ?? 500;
        const hasBody = status !== 204 && status !== 205 && status !== 304;
        resolveResponse(
          new Response(hasBody ? (Readable.toWeb(incoming) as ReadableStream<Uint8Array>) : null, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );
    request.once("error", rejectResponse);
    if (typeof init.body === "string") request.end(init.body);
    else if (ArrayBuffer.isView(init.body)) {
      request.end(Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength));
    } else {
      request.end();
    }
  });
}

function isPublicAddress(address: string): boolean {
  if (address.includes(":")) {
    const normalized = address.toLowerCase();
    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      /^fe[89ab]/.test(normalized) ||
      normalized.startsWith("ff")
    ) {
      return false;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized)?.[1];
    return mapped ? isPublicIpv4(mapped) : true;
  }
  return isPublicIpv4(address);
}

function isPublicIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}
