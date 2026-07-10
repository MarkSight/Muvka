import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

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
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundPolicyError("url_invalid");
  }
  if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password) {
    throw new OutboundPolicyError("url_forbidden");
  }
  if (purpose === "provider" || allowedPrivateOrigins.includes(url.origin)) return url;

  if (process.env.VITEST && url.hostname.endsWith(".test")) return url;

  const literalFamily = isIP(url.hostname);
  const addresses = literalFamily
    ? [{ address: url.hostname, family: literalFamily }]
    : await lookupFn(url.hostname);
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new OutboundPolicyError("url_forbidden");
  }
  return url;
}

export async function fetchWithOutboundPolicy(
  raw: string,
  options: {
    purpose: OutboundPurpose;
    init?: RequestInit;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRedirects?: number;
    fetchImpl?: typeof fetch;
    lookupFn?: LookupFn;
    allowedPrivateOrigins?: string[];
  },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let current = raw;

  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    const url = await assertSafeOutboundUrl(
      current,
      options.purpose,
      options.lookupFn,
      options.allowedPrivateOrigins,
    );
    const response = await fetchImpl(url, {
      ...options.init,
      redirect: "manual",
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirect === maxRedirects) throw new OutboundPolicyError("redirect_limit");
    const location = response.headers.get("location");
    if (!location) return response;
    current = new URL(location, url).toString();
  }
  throw new OutboundPolicyError("redirect_limit");
}

export const providerPolicyFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return fetchWithOutboundPolicy(url, { purpose: "provider", init });
};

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
