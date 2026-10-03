/**
 * 出站请求的安全策略：URL 合法性、私网地址拦截、重定向限制、超时合并与 DNS 固定。
 *
 * 防的是什么：SSRF。URL 可能来自用户（参考媒体地址、自定义 provider 的 baseUrl），解析后先拦掉
 * 指向回环、私网、CGNAT、链路本地与保留段的地址，避免把服务端当跳板去打内网或云元数据地址。
 * 校验通过后按解析出的 IP 直连（DNS 固定），防止「校验时是公网 IP、连接时被重绑定到内网」。
 * provider 请求还带凭证与提示词，所以跨源重定向直接拒绝，绝不复用凭证。
 *
 * `purpose` 决定强度：`provider` 是 provider 配置行里存的服务地址（本机 LM Studio / ComfyUI、
 *   自建中转都走这条），信任来自配置权限，不做地址限制；`remote_media` 是请求里带的外部素材，
 *   走全部检查。
 * 边界：只保证「连到哪里」，不管响应内容大小（见 `resourceBudget.ts`）与业务重试。
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

/** 出站用途：`provider` 是配置好的服务端地址，`remote_media` 是用户给的外部素材（更严）。 */
export type OutboundPurpose = "provider" | "remote_media";

/** 出站策略拒绝时抛的错误；`code` 稳定，调用方按 code 分类而不是读 message。 */
export class OutboundPolicyError extends Error {
  constructor(readonly code: "url_invalid" | "url_forbidden" | "redirect_limit") {
    super(code);
  }
}

type LookupAddress = { address: string; family: number };
type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

/** 只校验 URL 是否允许出站，不返回解析结果；需要固定 IP 时用 {@link resolveSafeOutboundTarget}。 */
export async function assertSafeOutboundUrl(
  raw: string,
  purpose: OutboundPurpose,
  lookupFn: LookupFn = async (hostname) => lookup(hostname, { all: true }),
  allowedPrivateOrigins: string[] = [],
): Promise<URL> {
  return (await resolveSafeOutboundTarget(raw, purpose, lookupFn, allowedPrivateOrigins)).url;
}

/**
 * 校验出站目标，返回 URL 与（必要时）要固定的解析地址。
 *
 * 规则：只允许 http/https，不允许 URL 里内嵌用户名/密码；`provider` 与显式白名单 origin 跳过
 * 地址检查；其余用途要求解析出的每个地址都是公网地址，任一为私网即拒绝（含混合解析结果）。
 * `pinnedAddress` 取第一个解析结果，调用方直连它以规避校验后的 DNS 重绑定。
 */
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

  // 测试用的内网域名（`*.test`）放行，且只在 vitest 下生效——生产构建里 VITEST 为空。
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

/**
 * 按策略发一次请求，手动跟随重定向（默认最多 3 跳）。
 *
 * 超时：`timeoutMs` 缺省 30s，显式传 null 表示调用方的 signal 已经拥有整段截止时间（AI SDK 的
 * 模型调用就是这种情况，它的 signal 是空闲窗口而非固定计时器，不能被这里的默认值替换）。
 * 若同时给了调用方 signal 与超时，用 `AbortSignal.any` 合并。
 * 重定向：每次跳转都重新做地址校验；`provider` 用途只允许同源跳转，防止凭证被带到别的源。
 * 跳转响应体会主动取消，避免连接悬着。
 */
export async function fetchWithOutboundPolicy(
  raw: string,
  options: {
    purpose: OutboundPurpose;
    init?: RequestInit;
    signal?: AbortSignal;
    /** 传 null 表示调用方的 signal 已经拥有请求截止时间。 */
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
    // provider 请求带凭证和提示词，重定向只能在同源内复用这些值。
    if (options.purpose === "provider" && next.origin !== url.origin) {
      throw new OutboundPolicyError("url_forbidden");
    }
    current = next.toString();
  }
  throw new OutboundPolicyError("redirect_limit");
}

/** AI SDK 模型调用用的 fetch：走 `provider` 策略，并把调用方的 signal 当作唯一截止时间。 */
export const providerPolicyFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return fetchWithOutboundPolicy(url, {
    purpose: "provider",
    init,
    // AI SDK 模型调用把 LLM 执行截止时间挂在 init.signal 上（是一个空闲窗口控制器，不是固定
    // 计时器——见 packages/agent/src/session.ts）。不要用出站策略的 30s 默认值替换它。
    ...(init?.signal ? { timeoutMs: null } : {}),
  });
};

/**
 * 用解析出的固定 IP 直连，绕开第二次 DNS 解析（校验与实际连接之间的重绑定窗口）。
 *
 * 只支持字符串与 `ArrayBuffer` 视图两种请求体：内网地址直连是我们自己拼的请求，不需要完整
 * fetch 语义；出现其他类型（如 FormData/流）直接拒绝，避免把不完整实现用坏。
 * 204/205/304 不带响应体，构造 `Response` 时给 null。
 */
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
        lookup: (_hostname, options, callback) => {
          // Node 的自动地址族选择要求 all=true 的 lookup 返回地址数组。
          // 两种契约都只返回已经验证的固定地址，不能再次解析域名。
          if (options.all) {
            callback(null, [{ address: pinned.address, family: pinned.family as 4 | 6 }]);
          } else {
            callback(null, pinned.address, pinned.family as 4 | 6);
          }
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

/**
 * 地址是否可按公网访问。IPv6 拦掉未指定/回环、唯一本地（`fc00::/7`）、链路本地与多播；
 * `::ffff:` 映射的 IPv4 按其 IPv4 段判断。IPv4 见 {@link isPublicIpv4}。
 */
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

/**
 * IPv4 公网地址判断：拦掉「本网络」「私网」「回环」「链路本地」「CGNAT」「benchmark」与
 * 多播/保留段（>=224）。
 *
 * 注意 `169.254.0.0/16` 是链路本地，云服务器的元数据服务就在这一段，是 SSRF 的首要目标。
 */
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
