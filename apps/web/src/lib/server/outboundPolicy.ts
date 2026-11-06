import { createHash } from "node:crypto";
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
 * 线路：放行判定（`resolveSafeOutboundTarget`）与配置无关，同一请求在直连 / 系统代理 / 自定义代理下结论
 * 完全相同；放行之后才由 `outboundRoute.ts` 的 `decideOutboundRoute` 在三种传输里选线路，永远不能把拒绝变成放行：
 *   direct          全局 fetch + 显式 `dispatcher`（共享直连 Agent，中和 `NODE_USE_ENV_PROXY`）；
 *   direct_pinned   `fetchPinnedAddress`，请求选项显式 `agent: false`（不借用全局 agent，环境代理旁路不了 DNS 固定）；
 *   proxy           全局 fetch + `dispatcher: ProxyAgent(端点)`，凭证只经 `token` 发给代理，从不进请求头。
 * 凭证与请求头：每一跳剥离调用方的 `proxy-*` 头；`remote_media` 跨源重定向后请求头收窄到白名单；`provider`
 * 跨源重定向一律拒绝（代理模式同样）。只有走代理的失败才分类成 `OutboundProxyError`，message 只有码。
 * 被 `scripts/security-policy.test.mjs` 按源码文本扫描：本文件必须含 `agent: false` 与 `dispatcher:`，
 * 且是仓库里唯一允许导入底层 HTTP 库（undici）与 `node:http(s)` 的非测试文件。
 * 边界：只保证「连到哪里」，不管响应内容大小（见 `resourceBudget.ts`）与业务重试。
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { Agent, ProxyAgent } from "undici";
import { cachedDispatcher, currentOutboundConfig } from "./outboundNetworkSettings";
import {
  type EffectiveOutboundConfig,
  type ProxyEndpoint,
  decideOutboundRoute,
} from "./outboundRoute";

/** 出站用途：`provider` 是配置好的服务端地址，`remote_media` 是用户给的外部素材（更严）。 */
export type OutboundPurpose = "provider" | "remote_media";

/** 出站策略拒绝时抛的错误；`code` 稳定，调用方按 code 分类而不是读 message。 */
export class OutboundPolicyError extends Error {
  constructor(
    readonly code:
      | "url_invalid"
      | "url_forbidden"
      | "redirect_cross_origin_blocked"
      | "redirect_limit",
  ) {
    super(code);
  }
}

/** 走代理时的失败码；`message` 只有码，不拼任何地址或凭证。 */
export type OutboundProxyErrorCode =
  | "proxy_unreachable"
  | "proxy_auth_failed"
  | "proxy_tunnel_refused"
  | "system_proxy_unsupported"
  | "system_proxy_unreadable"
  | "proxy_credentials_missing"
  | "outbound_network_config_invalid";

/** 代理这一跳的失败；`detail` 只带状态码与底层错误码，不带地址、用户名或密码。 */
export class OutboundProxyError extends Error {
  constructor(
    readonly code: OutboundProxyErrorCode,
    readonly detail?: { status?: number; causeCode?: string },
  ) {
    super(code);
    this.name = "OutboundProxyError";
  }
}

type LookupAddress = { address: string; family: number };
type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

/** 套接字层错误一律归代理这一跳：代理模式下本机只连代理，目标由代理去连。 */
const PROXY_SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * 把走代理时 `fetch failed` 的 cause 链（最多 4 层）分类成 {@link OutboundProxyError}；认不出的返回 null，
 * 由调用方原样抛出。TLS 证书错误不分类（可能来自代理也可能来自目标，不猜）。
 * 匹配依赖 undici 7.x 的错误形状（407：`InvalidArgumentError` 含 `(407)`；CONNECT 非 200：`AbortError`
 * 含 `Proxy response (NNN)`），升级该依赖时由集成测试先红。
 */
export function classifyProxyFailure(error: unknown): OutboundProxyError | null {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor; depth++) {
    const current = cursor as { code?: unknown; message?: unknown; cause?: unknown };
    const message = typeof current.message === "string" ? current.message : "";
    const tunnel = /Proxy response \((\d{3})\)/.exec(message);
    if (tunnel?.[1]) {
      const status = Number(tunnel[1]);
      return new OutboundProxyError(status === 407 ? "proxy_auth_failed" : "proxy_tunnel_refused", {
        status,
      });
    }
    if (current.code === "UND_ERR_INVALID_ARG" && /\(407\)/.test(message)) {
      return new OutboundProxyError("proxy_auth_failed", { status: 407 });
    }
    if (typeof current.code === "string") {
      if (/^(CERT_|DEPTH_ZERO|ERR_TLS_|UNABLE_TO_|SELF_SIGNED)/.test(current.code)) return null;
      if (PROXY_SOCKET_CODES.has(current.code)) {
        return new OutboundProxyError("proxy_unreachable", { causeCode: current.code });
      }
    }
    cursor = current.cause;
  }
  return null;
}

/**
 * 每一跳派发前的请求头卫生：剥离调用方的 `proxy-*` 头（防伪造代理认证，也避免代理客户端拒绝）。
 * 没有任何改动时原样返回调用方的对象，不改变其形状。
 */
function sanitizeOutboundHeaders(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (!headers) return headers;
  const source = new Headers(headers);
  let changed = false;
  const kept: Record<string, string> = {};
  for (const [key, value] of source.entries()) {
    if (key.startsWith("proxy-")) {
      changed = true;
      continue;
    }
    kept[key] = value;
  }
  return changed ? kept : headers;
}

/** 代理 dispatcher 的缓存身份：端点身份加凭证指纹，指纹不可逆，身份不出现在任何日志里。 */
function proxyIdentity(endpoint: ProxyEndpoint): string {
  const fingerprint = endpoint.auth
    ? createHash("sha256")
        .update(`${endpoint.auth.username}:${endpoint.auth.password}`)
        .digest("hex")
        .slice(0, 16)
    : "anonymous";
  return `proxy:${endpoint.scheme}://${endpoint.host}:${endpoint.port}#${fingerprint}`;
}

/** 到代理这一跳的 dispatcher：`uri` 永不含凭证；https 目标走 CONNECT，http 目标走绝对形式。 */
function proxyDispatcher(endpoint: ProxyEndpoint): ProxyAgent {
  return cachedDispatcher(proxyIdentity(endpoint), () => {
    const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
    const credentials = endpoint.auth
      ? Buffer.from(`${endpoint.auth.username}:${endpoint.auth.password}`).toString("base64")
      : null;
    return new ProxyAgent({
      uri: `${endpoint.scheme}://${host}:${endpoint.port}`,
      proxyTunnel: false,
      ...(credentials ? { token: `Basic ${credentials}` } : {}),
    });
  });
}

/** 进程级共享直连 Agent；显式传入以中和 `NODE_USE_ENV_PROXY`（身份不以 `proxy:` 开头，设置变更时不会被关闭）。 */
function directDispatcher(): Agent {
  return cachedDispatcher("direct", () => new Agent());
}

/** 代理模式下对 provider / 白名单 origin 做一次本机解析（1.5 秒超时）；失败或超时为 `"unresolved"`。 */
async function resolveForRouting(
  url: URL,
  lookupFn: LookupFn,
): Promise<LookupAddress[] | "unresolved" | "not_needed"> {
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (isIP(host)) return "not_needed";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupFn(url.hostname),
      new Promise<"unresolved">((resolve) => {
        timer = setTimeout(() => resolve("unresolved"), 1_500);
      }),
    ]);
  } catch {
    return "unresolved";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

  // IPv6 字面量的 hostname 带方括号（`[::1]`），不去掉就认不出字面量、会被当域名去解析
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const literalFamily = isIP(host);
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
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
 * 重定向：任何用途跨源跳转（含 https→http 降级）一律拒绝（`redirect_cross_origin_blocked`），
 * URL、请求头与请求体绝不发给另一源；带请求体或非幂等方法不跟随任何重定向（含同源，不重放）；
 * 同源跳转仅 GET / HEAD 允许，303 之后下一跳一律以 GET 继续，且每一跳重新做地址校验并重新选路。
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
    /** 只供连接测试路由与测试使用：指定本次调用的有效出站配置，缺省取进程级当前配置。 */
    outboundConfig?: EffectiveOutboundConfig;
  },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const config = options.outboundConfig ?? (await currentOutboundConfig());
  const lookupFn: LookupFn =
    options.lookupFn ?? (async (hostname) => lookup(hostname, { all: true }));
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
  // 带请求体或非幂等方法的请求不跟随任何重定向（含同源）：不重放、不把体发给任何地址。
  const method = (options.init?.method ?? "GET").toUpperCase();
  const hasBody = options.init?.body != null;
  // 303 之后下一跳一律以 GET 继续（只有 GET / HEAD 能走到跳转，所以只影响 HEAD）。
  let followMethod: string | undefined;

  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    const target = await resolveSafeOutboundTarget(
      current,
      options.purpose,
      options.lookupFn,
      options.allowedPrivateOrigins,
    );
    const url = target.url;
    const allowedPrivateOrigin = options.allowedPrivateOrigins?.includes(url.origin) ?? false;
    const treatedLikeProvider = options.purpose === "provider" || allowedPrivateOrigin;
    const route = decideOutboundRoute({
      url,
      purpose: options.purpose,
      target,
      allowedPrivateOrigin,
      config,
      resolved:
        config.kind === "proxy" && treatedLikeProvider
          ? await resolveForRouting(url, lookupFn)
          : "not_needed",
    });
    if (route.kind === "blocked") throw new OutboundProxyError(route.code);
    const headers = sanitizeOutboundHeaders(options.init?.headers);
    const init = {
      ...options.init,
      ...(headers === undefined ? {} : { headers }),
      ...(followMethod ? { method: followMethod } : {}),
      redirect: "manual" as const,
      signal,
    };
    const response = await dispatchOutbound(
      url,
      init,
      route,
      target,
      options.fetchImpl ?? null,
      fetchImpl,
    );
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirect === maxRedirects) throw new OutboundPolicyError("redirect_limit");
    if (hasBody || (method !== "GET" && method !== "HEAD")) {
      throw new OutboundPolicyError("redirect_cross_origin_blocked");
    }
    if (response.status === 303) followMethod = "GET";
    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel().catch(() => {});
    const next = new URL(location, url);
    // 任何用途（含白名单私有源）跨源跳转一律拒绝：URL、请求头与请求体绝不发给另一源（INV-2）。
    if (next.origin !== url.origin) {
      throw new OutboundPolicyError("redirect_cross_origin_blocked");
    }
    current = next.toString();
  }
  throw new OutboundPolicyError("redirect_limit");
}

/**
 * 三条传输（D-905）。`injected` 是测试缝：注入时依旧计算路由并把 `dispatcher` 放进 init——假 fetch 忽略它，
 * 真 fetch 会照样走所选线路，所以「注入一个真实 fetch」不构成旁路；注入时不走固定地址分支。
 * 只有走代理的失败才分类成 `OutboundProxyError`，其余错误原样抛出。
 */
async function dispatchOutbound(
  url: URL,
  init: RequestInit,
  route: Exclude<ReturnType<typeof decideOutboundRoute>, { kind: "blocked" }>,
  target: { pinnedAddress?: LookupAddress },
  injected: typeof fetch | null,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (route.kind === "direct") {
    if (route.pinned && !injected && target.pinnedAddress) {
      return fetchPinnedAddress(url, init, target.pinnedAddress);
    }
    return fetchImpl(url, withDispatcher(init, directDispatcher()));
  }
  try {
    return await fetchImpl(url, withDispatcher(init, proxyDispatcher(route.endpoint)));
  } catch (error) {
    throw classifyProxyFailure(error) ?? error;
  }
}

/**
 * 全局 `RequestInit` 的类型来自运行时类型包，不含 `dispatcher`，也与 undici 7.x 的 `Dispatcher` 类型不完全
 * 一致：只在这一处做类型断言，运行时内置 fetch 会照常读取这个字段。
 */
function withDispatcher(init: RequestInit, dispatcher: Agent | ProxyAgent): RequestInit {
  return { ...init, dispatcher } as RequestInit;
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
        // 显式不用全局 agent：环境代理（`NODE_USE_ENV_PROXY`）接管全局 agent 时会按主机名重新解析，DNS 固定就失效了
        agent: false,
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
export function isPublicAddress(address: string): boolean {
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
    if (mapped) return isPublicIpv4(mapped);
    // URL 解析会把 `[::ffff:127.0.0.1]` 规范成十六进制写法 `::ffff:7f00:1`，同样要还原成 IPv4 判断
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1] ?? "0", 16);
      const low = Number.parseInt(mappedHex[2] ?? "0", 16);
      return isPublicIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return true;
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
